import crypto from 'crypto';
import Booking from '../models/Booking.js';
import { ApiError } from '../utils/apiError.js';
import { assertObjectId } from '../utils/validate.js';
import { formatIst } from '../utils/time.js';
import {
  mockPayments,
  mockPaymentsAllowed,
  getInstance,
} from '../services/paymentGateway.js';

/**
 * If Razorpay keys are not configured we run in DEV MOCK MODE: payment is
 * simulated so the whole flow (booking → paid → routing → QR → tracking) can
 * be demonstrated without a Razorpay account. That decision lives in
 * `services/paymentGateway.js` so the refund path reaches the same answer.
 */

/*
 * There is no confirmation email, and that is deliberate.
 *
 * Sending one reliably needs a domain we own and have verified: hosting tiers
 * block outbound SMTP, and transactional providers will only deliver to the
 * sender's own address until a domain is proved. What that produced was an
 * email that reached exactly one person and silently 403'd for everyone else —
 * and a confirmation that quietly does not arrive is worse than none, because
 * the student stops looking for the information and starts waiting for it.
 *
 * So the ticket lives where it cannot go missing. Payment lands on the
 * confirmation screen, the booking is in My Bookings with its stop, fare and
 * QR code, and the departure time appears there once routing runs. Nothing
 * about the journey depends on a message we cannot guarantee.
 */

/**
 * Loads a booking the caller owns and is allowed to pay for.
 *
 * The deadline check is the important one, and it was missing. Bookings closed
 * on the deadline, but *paying* did not — so a seat reserved and left unpaid
 * could be settled days later, after the buses for that sitting had already
 * been formed, seated and published. The money arrived for a journey that was
 * already planned without them.
 *
 * Once the window shuts, the cohort is final. That is the whole reason routing
 * can produce short routes: it sees everybody at once. Letting payments trickle
 * in afterwards quietly reopens a decision that has already been made, and
 * lands the problem on whoever is holding the boarding list.
 */
async function loadPayableBooking(req) {
  const booking = await Booking.findOne({
    _id: assertObjectId(req.body.bookingId, 'bookingId'),
    user: req.user._id,
  }).populate('exam session');

  if (!booking) throw ApiError.notFound('Booking not found');
  if (booking.status === 'cancelled')
    throw ApiError.badRequest('This booking was cancelled');
  if (['paid', 'assigned'].includes(booking.status))
    throw ApiError.badRequest('Already paid');

  const deadline = booking.exam?.bookingDeadline;
  if (deadline && new Date(deadline).getTime() < Date.now())
    throw ApiError.badRequest(
      'Bookings for this exam have closed, so this seat can no longer be paid for. ' +
        'It has been released for someone else.'
    );

  if (booking.session && new Date(booking.session.gateClose).getTime() < Date.now())
    throw ApiError.badRequest('That exam session has already taken place');

  return booking;
}

// POST /api/payments/order  { bookingId }
export async function createOrder(req, res) {
  const booking = await loadPayableBooking(req);

  // DEV MOCK: no Razorpay keys → tell the client to use the mock-confirm flow
  if (mockPayments)
    return res.json({ mock: true, bookingId: booking._id, amount: booking.fare * 100 });

  const order = await getInstance().orders.create({
    amount: booking.fare * 100, // paise
    currency: 'INR',
    receipt: `booking_${booking._id}`,
  });

  booking.razorpayOrderId = order.id;
  await booking.save();

  res.json({
    orderId: order.id,
    amount: order.amount,
    currency: order.currency,
    keyId: process.env.RAZORPAY_KEY_ID,
  });
}

/**
 * POST /api/payments/mock-confirm  { bookingId }   (DEV / EXPLICIT DEMO ONLY)
 *
 * Refused outside development, with no override. This exists so the project
 * can be cloned and run with nothing but a database URL; it is not a way to
 * deploy without a gateway. "Mark my booking paid for free" should not be one
 * environment variable away from being live, so there is no such variable.
 */
export async function mockConfirm(req, res) {
  if (!mockPaymentsAllowed())
    throw ApiError.forbidden('Mock payments are disabled in production');
  if (!mockPayments)
    throw ApiError.badRequest('Mock payments disabled (Razorpay is configured)');

  const booking = await loadPayableBooking(req);
  booking.status = 'paid';
  booking.razorpayPaymentId = 'mock_' + Date.now();
  booking.paidAt = new Date();
  await booking.save();

  res.json({ success: true, booking, mock: true });
}

/** Constant-time comparison of two hex signatures, safe on any input length. */
function signaturesMatch(provided, expected) {
  const a = Buffer.from(String(provided || ''));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Marks one booking paid, exactly once.
 *
 * The browser callback and the webhook both land here, often within the same
 * second, so the state change is a single conditional write rather than a read
 * followed by a save. The order id is part of the condition: a booking that has
 * no order, or a newer one, cannot be settled by somebody else's payment.
 *
 * Returns the updated booking, or null when nothing matched.
 */
async function settleBooking({ bookingId, orderId, paymentId }) {
  try {
    return await Booking.findOneAndUpdate(
      { _id: bookingId, status: 'pending', razorpayOrderId: orderId },
      { $set: { status: 'paid', razorpayPaymentId: paymentId, paidAt: new Date() } },
      { new: true }
    );
  } catch (err) {
    if (err.code === 11000)
      throw ApiError.conflict('That payment has already been used for another booking');
    throw err;
  }
}

// POST /api/payments/verify  (real Razorpay flow)
export async function verifyPayment(req, res) {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature)
    throw ApiError.badRequest('Missing payment verification fields');

  const orderId = String(razorpay_order_id);
  const paymentId = String(razorpay_payment_id);

  // The signature proves Razorpay produced this result, not the browser.
  // Trusting the client's "payment succeeded" callback would make the whole
  // payment step decorative.
  const expected = crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
  if (!signaturesMatch(razorpay_signature, expected))
    throw ApiError.badRequest('Payment signature verification failed');

  // The webhook may have settled this very payment a moment ago. That is a
  // success, and telling the student "already paid" as an error would not be.
  const settled = await Booking.findOne({
    _id: assertObjectId(req.body.bookingId, 'bookingId'),
    user: req.user._id,
    status: { $in: ['paid', 'assigned'] },
    razorpayOrderId: orderId,
    razorpayPaymentId: paymentId,
  }).populate('exam session');
  if (settled)
    return res.json({
      success: true,
      booking: settled,
      paidAtLabel: formatIst(settled.paidAt),
    });

  const booking = await loadPayableBooking(req);

  // The order id must be the one we created for THIS booking, otherwise a
  // valid signature from any other order would pay for any other seat. A
  // booking with no order at all fails too: it was never sent to checkout, so
  // no genuine payment for it can exist.
  if (booking.razorpayOrderId !== orderId)
    throw ApiError.badRequest('Payment does not match this booking');

  const updated = await settleBooking({ bookingId: booking._id, orderId, paymentId });
  if (!updated) throw ApiError.conflict('This booking changed while you were paying');
  await updated.populate('exam session');

  res.json({ success: true, booking: updated, paidAtLabel: formatIst(updated.paidAt) });
}

/**
 * POST /api/payments/webhook  (called by Razorpay, not by the browser)
 *
 * Covers the gap the browser callback leaves: a student who pays and then loses
 * signal, or closes the tab, has been charged but never reaches /verify. Razorpay
 * calls this endpoint itself, so the seat is confirmed either way.
 *
 * The signature is an HMAC of the *raw* body, which is why this route is given
 * the unparsed bytes in app.js. Re-serialising parsed JSON can reorder or
 * reformat it, and then a genuine signature would not match.
 *
 * Anything that is not ours to act on is answered with 200, because Razorpay
 * retries every other status for a day.
 */
export async function razorpayWebhook(req, res) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) return res.status(503).json({ message: 'Webhook is not configured' });

  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const expected = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  if (!signaturesMatch(req.headers['x-razorpay-signature'], expected))
    throw ApiError.badRequest('Webhook signature verification failed');

  let event;
  try {
    event = JSON.parse(raw.toString('utf8'));
  } catch {
    throw ApiError.badRequest('Malformed webhook body');
  }

  const payment = event?.payload?.payment?.entity;
  if (event?.event !== 'payment.captured' || !payment?.order_id || !payment?.id)
    return res.json({ received: true, action: 'ignored' });

  const booking = await Booking.findOne({ razorpayOrderId: String(payment.order_id) });
  if (!booking) return res.json({ received: true, action: 'no_matching_booking' });
  if (booking.razorpayPaymentId === payment.id)
    return res.json({ received: true, action: 'already_settled' });

  if (payment.amount !== booking.fare * 100) {
    console.error(`Webhook amount mismatch on booking ${booking._id}`);
    return res.json({ received: true, action: 'amount_mismatch' });
  }

  const updated = await settleBooking({
    bookingId: booking._id,
    orderId: String(payment.order_id),
    paymentId: String(payment.id),
  });
  if (!updated) {
    // Paid for a seat that was cancelled or settled in the meantime. Logged for
    // a person to settle, since guessing here would be moving someone's money.
    console.error(`Payment ${payment.id} arrived for booking ${booking._id} (${booking.status})`);
    return res.json({ received: true, action: 'needs_review' });
  }
  res.json({ received: true, action: 'settled' });
}
