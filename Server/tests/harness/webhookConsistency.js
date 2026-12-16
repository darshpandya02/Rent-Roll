// Webhook consistency harness.
//
// Drives booking transactions through the real HTTP endpoints: POST /api/bookings/bookcar
// creates the booking (with a locally minted PaymentIntent id instead of calling
// Stripe), then Stripe-shaped events signed with a test webhook secret
// (stripe.webhooks.generateTestHeaderString) are POSTed to /webhooks/stripe with
// duplicates, reordering, failures, refunds, cancellations and tampered
// signatures. At the end every booking's stored state is compared with the state
// it should have ended in.
//
// These are signed test events, not Stripe test-mode payments. See the README for
// rerunning against real Stripe test mode with the Stripe CLI.

const crypto = require("crypto");
const request = require("supertest");
const Stripe = require("stripe");
const { apply } = require("../../Payments/bookingStates");

const SCENARIOS = {
  // name: { logical: event order as Stripe would produce it, deliver: indices in
  //         the order they reach us (repeats = duplicates), expected final state }
  succeeded: { logical: ["S"], deliver: [0], expected: "confirmed" },
  succeeded_duplicates: { logical: ["S"], deliver: [0, 0, 0], expected: "confirmed" },
  succeeded_concurrent_duplicates: { logical: ["S"], deliver: [[0, 0, 0]], expected: "confirmed" },
  failed: { logical: ["F"], deliver: [0], expected: "payment_failed" },
  failed_then_retry_succeeded: { logical: ["F", "S"], deliver: [0, 1], expected: "confirmed" },
  retry_succeeded_before_failed: { logical: ["F", "S"], deliver: [1, 0], expected: "confirmed" },
  failed_twice_then_cancelled: { logical: ["F", "F", "C"], deliver: [0, 1, 2], expected: "cancelled" },
  cancelled_before_failed: { logical: ["F", "C"], deliver: [1, 0, 1], expected: "cancelled" },
  refunded: { logical: ["S", "R"], deliver: [0, 1], expected: "refunded" },
  refund_before_succeeded: { logical: ["S", "R"], deliver: [1, 0], expected: "refunded" },
  refund_with_duplicates: { logical: ["S", "R"], deliver: [0, 1, 0, 1, 0], expected: "refunded" },
  failed_retry_refunded_shuffled: { logical: ["F", "S", "R"], deliver: [2, 0, 1, 0], expected: "refunded" },
  bad_signature_then_valid: { logical: ["S"], deliver: ["T0", 0], expected: "confirmed" },
  abandoned_checkout: { logical: [], deliver: [], expected: "pending_payment" },
};

const EVENT_TYPE = {
  S: "payment_intent.succeeded",
  F: "payment_intent.payment_failed",
  C: "payment_intent.canceled",
  R: "charge.refunded",
};

// Small deterministic PRNG so a run can be reproduced from its seed.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const randId = (prefix, rand) =>
  prefix + "_" + Array.from({ length: 24 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(rand() * 36)]).join("");

function buildEvent(kind, { pi, bookingId, amount, created, rand }) {
  const type = EVENT_TYPE[kind];
  let object;
  if (kind === "R") {
    object = {
      id: randId("ch", rand),
      object: "charge",
      amount,
      amount_refunded: amount,
      currency: "usd",
      payment_intent: pi,
      refunded: true,
      status: "succeeded",
      metadata: { bookingId },
    };
  } else {
    object = {
      id: pi,
      object: "payment_intent",
      amount,
      currency: "usd",
      status: { S: "succeeded", F: "requires_payment_method", C: "canceled" }[kind],
      last_payment_error: kind === "F" ? { code: "card_declined", decline_code: "insufficient_funds" } : null,
      metadata: { bookingId },
    };
  }
  return {
    id: randId("evt", rand),
    object: "event",
    api_version: "2025-01-27.acacia",
    created,
    livemode: false,
    pending_webhooks: 1,
    type,
    data: { object },
  };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[Math.max(0, idx)] * 100) / 100;
}

async function runConsistency({
  app,
  models, // { User, Car, Booking, ProcessedEvent }
  metrics, // the Metrics/emf module, its sink is captured during the run
  payments, // the Payments/provider module
  transactions = 280,
  seed = 20231101,
  concurrency = 12,
  secret = "whsec_test_" + crypto.randomBytes(16).toString("hex"),
  webhookPath = "/webhooks/stripe",
}) {
  const rand = mulberry32(seed);
  const t0 = Date.now();
  const previousSecret = process.env.STRIPE_WEBHOOK_SECRET;
  process.env.STRIPE_WEBHOOK_SECRET = secret;

  // Capture EMF output so the metrics can be reconciled with the bookings.
  const emitted = [];
  metrics.setSink((line) => emitted.push(JSON.parse(line)));

  // Stand-in for stripe.paymentIntents.create: same id shape, no network call.
  payments.setProvider({
    mode: "stripe-simulated",
    async createPaymentIntent({ bookingId }) {
      const id = randId("pi", rand);
      return { id, clientSecret: `${id}_secret_${bookingId.slice(-6)}` };
    },
  });

  const counters = {
    webhookRequests: 0,
    validDeliveries: 0,
    duplicateDeliveries: 0,
    signatureRejections: 0,
    inProgressRetries: 0,
    outOfOrderTransactions: 0,
  };
  const uniqueEventIds = new Set();

  try {
    // A user and a small fleet to book against.
    const email = `harness-${seed}@example.com`;
    await request(app)
      .post("/api/users/register")
      .send({ username: `harness${seed}`, email, password: "harness-password", phone: "000000000000" });
    const login = await request(app).post("/api/users/login").send({ email, password: "harness-password" }).expect(200);
    const auth = `Bearer ${login.body.token}`;
    const carIds = [];
    for (let c = 0; c < 8; c++) {
      const id = new models.Booking.base.Types.ObjectId().toString();
      await models.Car.create({ _id: id, name: `Harness car ${c}`, image: "x.png", capacity: 4, fuelType: "Petrol", rentPerHour: 10 + c });
      carIds.push(id);
    }

    const names = Object.keys(SCENARIOS);
    const plans = Array.from({ length: transactions }, (_, i) => ({ i, scenario: names[i % names.length] }));

    async function deliver(event, { tamper = false } = {}) {
      const payload = JSON.stringify(event);
      const header = Stripe.webhooks.generateTestHeaderString({ payload, secret });
      // A tampered delivery keeps the valid signature but changes the bytes.
      const body = tamper ? payload.replace(`"amount":${event.data.object.amount}`, `"amount":1`) : payload;
      for (let attempt = 0; attempt < 8; attempt++) {
        counters.webhookRequests++;
        const res = await request(app)
          .post(webhookPath)
          .set("Content-Type", "application/json")
          .set("Stripe-Signature", header)
          .send(body);
        if (res.status === 409) {
          // Stripe would retry later; do the same.
          counters.inProgressRetries++;
          await new Promise((r) => setTimeout(r, 15 * (attempt + 1)));
          continue;
        }
        return res;
      }
      throw new Error(`event ${event.id} still in progress after retries`);
    }

    async function runOne(plan) {
      const spec = SCENARIOS[plan.scenario];
      const amount = Math.round((20 + rand() * 180) * 100) / 100;
      const day = 1 + (plan.i % 28);
      const slot = { from: `2026-12-${String(day).padStart(2, "0")} 10:00`, to: `2026-12-${String(day).padStart(2, "0")} 12:00` };
      const car = carIds[plan.i % carIds.length];
      const res = await request(app)
        .post("/api/bookings/bookcar")
        .set("Authorization", auth)
        .send({ car, bookedTimeSlots: slot, totalMins: 120, totalAmount: amount });
      if (res.status !== 200) throw new Error(`bookcar returned ${res.status}`);
      const { bookingId, paymentIntentId, status } = res.body;
      const createdStatus = status;

      const base = Math.floor(Date.now() / 1000);
      const events = spec.logical.map((kind, k) =>
        buildEvent(kind, { pi: paymentIntentId, bookingId: String(bookingId), amount: Math.round(amount * 100), created: base + k, rand })
      );
      events.forEach((e) => uniqueEventIds.add(e.id));

      // Is any event delivered before one that logically precedes it?
      const firsts = [];
      for (const d of spec.deliver.flat()) if (typeof d === "number" && !firsts.includes(d)) firsts.push(d);
      if (firsts.some((v, k) => k > 0 && v < firsts[k - 1])) counters.outOfOrderTransactions++;

      const seen = new Set();
      const responses = [];
      for (const step of spec.deliver) {
        if (Array.isArray(step)) {
          const out = await Promise.all(step.map((idx) => deliver(events[idx])));
          responses.push(...out.map((r, k) => ({ idx: step[k], r })));
        } else if (typeof step === "string" && step.startsWith("T")) {
          const r = await deliver(events[Number(step.slice(1))], { tamper: true });
          responses.push({ idx: null, tampered: true, r });
        } else {
          responses.push({ idx: step, r: await deliver(events[step]) });
        }
      }
      for (const { idx, tampered, r } of responses) {
        if (tampered) {
          if (r.status !== 400) throw new Error(`tampered event accepted with ${r.status}`);
          counters.signatureRejections++;
          continue;
        }
        if (r.status !== 200) throw new Error(`event delivery returned ${r.status}`);
        counters.validDeliveries++;
        if (r.body.duplicate) counters.duplicateDeliveries++;
        if (!r.body.duplicate) {
          // Exactly one delivery of each event may be processed; the rest must be flagged duplicates.
          if (seen.has(idx)) throw new Error(`event ${events[idx].id} was processed more than once`);
          seen.add(idx);
        }
      }
      if (seen.size !== events.length) throw new Error("an event was never processed");
      // Replay the first delivery of each event through the pure state machine to
      // get how many transitions should have been applied, and to which states.
      let st = "pending_payment";
      const transitions = [];
      for (const idx of firsts) {
        const nextSt = apply(st, events[idx].type);
        if (nextSt !== st) transitions.push(nextSt);
        st = nextSt;
      }
      return { ...plan, bookingId: String(bookingId), createdStatus, expected: spec.expected, simulated: st, transitions, events };
    }

    // Run transactions concurrently so deliveries for different bookings interleave.
    const results = [];
    let next = 0;
    async function worker() {
      while (next < plans.length) {
        const plan = plans[next++];
        results.push(await runOne(plan));
      }
    }
    await Promise.all(Array.from({ length: concurrency }, worker));
    results.sort((a, b) => a.i - b.i);

    // ---- verification, straight from the database ----
    const mismatches = [];
    const finalStates = {};
    const perScenario = {};
    for (const r of results) {
      const b = await models.Booking.findById(r.bookingId).lean();
      const car = await models.Car.findById(String(b.car)).lean();
      const heldSlots = car.bookedTimeSlots.filter((s) => s.booking === r.bookingId).length;
      const shouldHold = ["pending_payment", "confirmed"].includes(r.expected);
      // Each logical event should have changed the booking at most once.
      const uniqueApplied = new Set(b.appliedEvents).size === b.appliedEvents.length;

      const problems = [];
      if (r.createdStatus !== "pending_payment") problems.push(`created as ${r.createdStatus}`);
      if (b.status !== r.expected) problems.push(`status ${b.status}, expected ${r.expected}`);
      if (r.simulated !== r.expected) problems.push(`state machine replay gives ${r.simulated}`);
      if (b.appliedEvents.length !== r.transitions.length) problems.push(`${b.appliedEvents.length} transitions applied, expected ${r.transitions.length}`);
      if (heldSlots !== (shouldHold ? 1 : 0)) problems.push(`car holds ${heldSlots} slots for booking`);
      if (!uniqueApplied) problems.push("an event was applied twice");
      if (problems.length) mismatches.push({ transaction: r.i, scenario: r.scenario, bookingId: r.bookingId, problems });

      finalStates[b.status] = (finalStates[b.status] || 0) + 1;
      const s = (perScenario[r.scenario] = perScenario[r.scenario] || { transactions: 0, passed: 0, expected: r.expected });
      s.transactions++;
      if (!problems.length) s.passed++;
    }

    const processed = await models.ProcessedEvent.find({ eventId: { $in: [...uniqueEventIds] } }).lean();
    const recordedDeliveries = processed.reduce((n, p) => n + p.deliveries, 0);
    const unprocessed = processed.filter((p) => p.status !== "processed").length;

    const metricSum = (name) => emitted.filter((e) => name in e).reduce((n, e) => n + e[name], 0);
    const latencies = emitted.filter((e) => "WebhookProcessingLatency" in e).map((e) => e.WebhookProcessingLatency).sort((a, b) => a - b);
    const expectedTransitions = (to) => results.reduce((n, r) => n + r.transitions.filter((t) => t === to).length, 0);

    const globalChecks = {
      every_event_recorded_once: processed.length === uniqueEventIds.size,
      no_event_left_processing: unprocessed === 0,
      deliveries_match_processed_store: recordedDeliveries === counters.validDeliveries,
      bookings_created_metric_matches: metricSum("BookingsCreated") === transactions,
      payments_succeeded_metric_matches: metricSum("PaymentsSucceeded") === expectedTransitions("confirmed"),
      payments_failed_metric_matches: metricSum("PaymentsFailed") === expectedTransitions("payment_failed"),
      refunded_metric_matches: metricSum("BookingsRefunded") === expectedTransitions("refunded"),
      cancelled_metric_matches: metricSum("BookingsCancelled") === expectedTransitions("cancelled"),
      duplicate_metric_matches: metricSum("WebhookDuplicates") === counters.duplicateDeliveries,
      signature_rejected_metric_matches: metricSum("WebhookSignatureRejected") === counters.signatureRejections,
    };

    const passed = mismatches.length === 0 && Object.values(globalChecks).every(Boolean);
    return {
      passed,
      generatedAt: new Date().toISOString(),
      note:
        "Stripe-shaped events signed locally with a test webhook secret via stripe.webhooks.generateTestHeaderString " +
        "and POSTed to the real webhook endpoint. PaymentIntent ids were minted locally; no Stripe account or " +
        "Stripe test mode was used.",
      environment: {
        node: process.version,
        stripeNode: Stripe.PACKAGE_VERSION,
        database: "mongodb-memory-server (in-memory MongoDB)",
      },
      seed,
      concurrency,
      totals: {
        transactions,
        uniqueEvents: uniqueEventIds.size,
        webhookRequests: counters.webhookRequests,
        acceptedDeliveries: counters.validDeliveries,
        duplicateDeliveries: counters.duplicateDeliveries,
        outOfOrderTransactions: counters.outOfOrderTransactions,
        signatureRejections: counters.signatureRejections,
        inProgressRetries: counters.inProgressRetries,
        mismatches: mismatches.length,
      },
      finalStates,
      scenarios: perScenario,
      globalChecks,
      metrics: {
        BookingsCreated: metricSum("BookingsCreated"),
        PaymentsSucceeded: metricSum("PaymentsSucceeded"),
        PaymentsFailed: metricSum("PaymentsFailed"),
        BookingsRefunded: metricSum("BookingsRefunded"),
        BookingsCancelled: metricSum("BookingsCancelled"),
        WebhookDuplicates: metricSum("WebhookDuplicates"),
        WebhookSignatureRejected: metricSum("WebhookSignatureRejected"),
        webhookLatencyMs: { p50: percentile(latencies, 50), p95: percentile(latencies, 95), p99: percentile(latencies, 99), samples: latencies.length },
      },
      durationMs: Date.now() - t0,
      mismatches,
    };
  } finally {
    metrics.setSink(null);
    payments.setProvider(null);
    if (previousSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
    else process.env.STRIPE_WEBHOOK_SECRET = previousSecret;
  }
}

module.exports = { runConsistency, SCENARIOS };
