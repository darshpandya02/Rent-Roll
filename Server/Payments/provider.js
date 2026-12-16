// Payment provider used when a booking is created.
//
// PAYMENTS_MODE=stripe  creates a Stripe PaymentIntent (needs STRIPE_SECRET_KEY);
//                       the booking stays pending_payment until the webhook confirms it.
// anything else (default) keeps the old demo behaviour: no card is charged and the
//                       booking is confirmed straight away. The public Vercel demo runs this way.
//
// Stripe has to be switched on explicitly so a stray STRIPE_SECRET_KEY in an
// environment never turns the demo into a flow the frontend can't finish.

const Stripe = require("stripe");

const CURRENCY = (process.env.PAYMENTS_CURRENCY || "usd").toLowerCase();

let override = null;
let stripeClient = null;

function stripe() {
  if (!stripeClient) {
    if (!process.env.STRIPE_SECRET_KEY) {
      throw new Error("PAYMENTS_MODE=stripe but STRIPE_SECRET_KEY is not set");
    }
    stripeClient = new Stripe(process.env.STRIPE_SECRET_KEY);
  }
  return stripeClient;
}

const stripeProvider = {
  mode: "stripe",
  async createPaymentIntent({ bookingId, userId, amountCents }) {
    const pi = await stripe().paymentIntents.create(
      {
        amount: amountCents,
        currency: CURRENCY,
        automatic_payment_methods: { enabled: true },
        metadata: { bookingId, userId },
      },
      // Retrying the booking request can't create a second PaymentIntent.
      { idempotencyKey: `booking-${bookingId}` }
    );
    return { id: pi.id, clientSecret: pi.client_secret };
  },
};

const mockProvider = { mode: "mock" };

function current() {
  if (override) return override;
  return process.env.PAYMENTS_MODE === "stripe" ? stripeProvider : mockProvider;
}

// Tests and the consistency harness swap in a provider that mints PaymentIntent
// ids locally, so the full flow runs without a Stripe account.
function setProvider(p) {
  override = p;
}

module.exports = { current, setProvider, CURRENCY };
