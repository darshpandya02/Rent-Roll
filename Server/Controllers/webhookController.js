const Stripe = require("stripe");
const Booking = require("../Models/bookingModel");
const ProcessedEvent = require("../Models/processedEventModel");
const { STATUS, transitionFor } = require("../Payments/bookingStates");
const { syncSlot } = require("../Payments/slots");
const metrics = require("../Metrics/emf");

// A claim left in "processing" this long belongs to a worker that died mid-event.
const STALE_CLAIM_MS = 60 * 1000;

const TRANSITION_METRIC = {
  [STATUS.CONFIRMED]: metrics.paymentSucceeded,
  [STATUS.PAYMENT_FAILED]: metrics.paymentFailed,
  [STATUS.REFUNDED]: metrics.bookingRefunded,
  [STATUS.CANCELLED]: metrics.bookingCancelled,
};

function isDuplicateKey(err) {
  return err && (err.code === 11000 || err.code === 11001);
}

// Payment intent events carry the PaymentIntent itself; charge events point at it.
function paymentRefs(obj) {
  if (!obj) return {};
  const paymentIntentId = obj.object === "payment_intent" ? obj.id : obj.payment_intent;
  const bookingId = obj.metadata && obj.metadata.bookingId;
  return { paymentIntentId, bookingId };
}

async function findBooking({ paymentIntentId, bookingId }) {
  if (paymentIntentId) {
    const b = await Booking.findOne({ stripePaymentIntentId: paymentIntentId });
    if (b) return b;
  }
  if (bookingId && /^[a-f0-9]{24}$/i.test(bookingId)) {
    const b = await Booking.findById(bookingId);
    // Only trust the metadata if the booking really is tied to this payment.
    if (b && (!paymentIntentId || !b.stripePaymentIntentId || b.stripePaymentIntentId === paymentIntentId)) {
      return b;
    }
  }
  return null;
}

// Returns true if this request owns the event and should process it.
async function claim(event) {
  try {
    await ProcessedEvent.create({ eventId: event.id, type: event.type });
    return { owned: true };
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
  }
  const existing = await ProcessedEvent.findOne({ eventId: event.id });
  if (existing && existing.status === "processed") {
    await ProcessedEvent.updateOne({ eventId: event.id }, { $inc: { deliveries: 1 } });
    return { owned: false, duplicate: true, outcome: existing.outcome };
  }
  const takenOver = await ProcessedEvent.findOneAndUpdate(
    { eventId: event.id, status: "processing", updatedAt: { $lt: new Date(Date.now() - STALE_CLAIM_MS) } },
    { $set: { updatedAt: new Date() }, $inc: { deliveries: 1 } }
  );
  if (takenOver) return { owned: true };
  return { owned: false, inProgress: true };
}

async function processEvent(event) {
  const transition = transitionFor(event.type);
  if (!transition) return { outcome: "unhandled_type" };

  const booking = await findBooking(paymentRefs(event.data && event.data.object));
  if (!booking) return { outcome: "no_booking" };

  // The status filter is the guard: duplicates and late events match nothing.
  const updated = await Booking.findOneAndUpdate(
    { _id: booking._id, status: { $in: transition.from } },
    { $set: { status: transition.to }, $push: { appliedEvents: event.id } },
    { new: true }
  );
  const current = updated || (await Booking.findById(booking._id));
  // Always reconcile the car's reservation, which also repairs a slot left
  // behind by a worker that crashed between the two writes.
  await syncSlot(current);

  if (updated) {
    const record = TRANSITION_METRIC[updated.status];
    if (record) record({ eventType: event.type });
    return { outcome: "applied", bookingId: String(booking._id), status: updated.status };
  }
  return { outcome: "ignored", bookingId: String(booking._id), status: current.status };
}

exports.handleStripeWebhook = async (req, res) => {
  const started = process.hrtime.bigint();
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    return res.status(500).json({ error: "Webhook secret is not configured" });
  }

  const payload = Buffer.isBuffer(req.body) || typeof req.body === "string" ? req.body : null;
  if (!payload) {
    return res.status(400).json({ error: "Expected the raw request body" });
  }

  let event;
  try {
    event = Stripe.webhooks.constructEvent(payload, req.headers["stripe-signature"], secret);
  } catch (err) {
    metrics.webhookSignatureRejected();
    return res.status(400).json({ error: "Invalid signature" });
  }

  const elapsedMs = () => Number(process.hrtime.bigint() - started) / 1e6;

  try {
    const c = await claim(event);
    if (c.duplicate) {
      metrics.webhookDuplicate({ eventType: event.type });
      metrics.webhookLatency(elapsedMs(), { eventType: event.type, outcome: "duplicate" });
      return res.json({ received: true, duplicate: true, outcome: c.outcome });
    }
    if (c.inProgress) {
      // Another delivery of the same event is being handled right now. A non-2xx
      // makes Stripe retry later, by which point it will be a clean duplicate.
      return res.status(409).json({ error: "Event is already being processed" });
    }

    let result;
    try {
      result = await processEvent(event);
    } catch (err) {
      // Give the event back so the retry can process it.
      await ProcessedEvent.deleteOne({ eventId: event.id, status: "processing" });
      throw err;
    }
    await ProcessedEvent.updateOne(
      { eventId: event.id },
      { $set: { status: "processed", outcome: result.outcome, bookingId: result.bookingId } }
    );
    metrics.webhookLatency(elapsedMs(), { eventType: event.type, outcome: result.outcome });
    return res.json({ received: true, ...result });
  } catch (err) {
    console.error("stripe webhook failed", event.id, err.message);
    return res.status(500).json({ error: "Webhook processing failed" });
  }
};
