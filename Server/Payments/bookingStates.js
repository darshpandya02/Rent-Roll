// Booking payment state machine.
//
// Stripe delivers webhooks at least once and in no guaranteed order, so every
// transition lists the states it is allowed to start from. The update is applied
// with a conditional findOneAndUpdate, so a late or duplicate event simply matches
// nothing and leaves the booking alone.
//
//   pending_payment --succeeded--> confirmed --refunded--> refunded
//   pending_payment --failed-----> payment_failed --succeeded (retry)--> confirmed
//   pending_payment / payment_failed --canceled--> cancelled
//
// A refund proves the payment went through, so it may arrive before the
// "succeeded" event and still win. Nothing leaves refunded or cancelled.

const STATUS = Object.freeze({
  PENDING_PAYMENT: "pending_payment",
  CONFIRMED: "confirmed",
  PAYMENT_FAILED: "payment_failed",
  REFUNDED: "refunded",
  CANCELLED: "cancelled",
});

const ALL_STATUSES = Object.values(STATUS);

// event type -> { to, from[] }
const TRANSITIONS = Object.freeze({
  "payment_intent.succeeded": {
    to: STATUS.CONFIRMED,
    from: [STATUS.PENDING_PAYMENT, STATUS.PAYMENT_FAILED],
  },
  "payment_intent.payment_failed": {
    to: STATUS.PAYMENT_FAILED,
    from: [STATUS.PENDING_PAYMENT],
  },
  "payment_intent.canceled": {
    to: STATUS.CANCELLED,
    from: [STATUS.PENDING_PAYMENT, STATUS.PAYMENT_FAILED],
  },
  "charge.refunded": {
    to: STATUS.REFUNDED,
    from: [STATUS.PENDING_PAYMENT, STATUS.PAYMENT_FAILED, STATUS.CONFIRMED],
  },
});

// States in which the car's time slot stays reserved for the booking.
const HOLDS_SLOT = new Set([STATUS.PENDING_PAYMENT, STATUS.CONFIRMED]);

function transitionFor(eventType) {
  return TRANSITIONS[eventType] || null;
}

// Pure version of the guard, used by unit tests and the consistency harness to
// compute the expected final state of a sequence of deliveries.
function apply(status, eventType) {
  const t = transitionFor(eventType);
  if (!t || !t.from.includes(status)) return status;
  return t.to;
}

module.exports = { STATUS, ALL_STATUSES, TRANSITIONS, HOLDS_SLOT, transitionFor, apply };
