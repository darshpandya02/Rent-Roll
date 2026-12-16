const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { MongoMemoryServer } = require("mongodb-memory-server");
const request = require("supertest");
const Stripe = require("stripe");

const SECRET = "whsec_unit_test_secret";
let mongo, app, mongoose, User, Car, Booking, ProcessedEvent, payments, metrics, states;
let emitted = [];

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri("rentroll-payments");
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  app = require("../server");
  mongoose = require("../Db/db");
  await mongoose.connectDb();
  User = require("../Models/userModal");
  Car = require("../Models/carModel");
  Booking = require("../Models/bookingModel");
  ProcessedEvent = require("../Models/processedEventModel");
  await ProcessedEvent.init();
  payments = require("../Payments/provider");
  metrics = require("../Metrics/emf");
  states = require("../Payments/bookingStates");
});

after(async () => {
  metrics.setSink(null);
  payments.setProvider(null);
  await mongoose.disconnect();
  await mongo.stop();
});

let piCounter = 0;
beforeEach(async () => {
  await Promise.all([User.deleteMany({}), Car.deleteMany({}), Booking.deleteMany({}), ProcessedEvent.deleteMany({})]);
  emitted = [];
  metrics.setSink((line) => emitted.push(JSON.parse(line)));
  payments.setProvider({
    mode: "stripe-simulated",
    async createPaymentIntent() {
      piCounter++;
      return { id: `pi_unit_${piCounter}`, clientSecret: `pi_unit_${piCounter}_secret_x` };
    },
  });
});

async function userToken(email = "pay@example.com") {
  await request(app).post("/api/users/register").send({ username: email.split("@")[0], email, password: "correct-horse" });
  const res = await request(app).post("/api/users/login").send({ email, password: "correct-horse" }).expect(200);
  return res.body.token;
}

async function newCar() {
  const id = new mongoose.Types.ObjectId().toString();
  await Car.create({ _id: id, name: "Civic", image: "x.png", capacity: 4, fuelType: "Petrol", rentPerHour: 20 });
  return id;
}

async function book(token, car) {
  const res = await request(app)
    .post("/api/bookings/bookcar")
    .set("Authorization", `Bearer ${token}`)
    .send({ car, bookedTimeSlots: { from: "2026-12-20 10:00", to: "2026-12-20 12:00" }, totalMins: 120, totalAmount: 40 })
    .expect(200);
  return res.body;
}

let evtCounter = 0;
function event(type, pi, bookingId, extra = {}) {
  evtCounter++;
  const object =
    type === "charge.refunded"
      ? { id: `ch_${evtCounter}`, object: "charge", payment_intent: pi, amount: 4000, refunded: true, metadata: { bookingId } }
      : { id: pi, object: "payment_intent", amount: 4000, metadata: { bookingId } };
  return { id: `evt_unit_${evtCounter}`, object: "event", type, created: 1700000000 + evtCounter, data: { object }, ...extra };
}

function send(evt, { secret = SECRET, path = "/webhooks/stripe" } = {}) {
  const payload = JSON.stringify(evt);
  const header = Stripe.webhooks.generateTestHeaderString({ payload, secret });
  return request(app).post(path).set("Content-Type", "application/json").set("Stripe-Signature", header).send(payload);
}

const metricCount = (name) => emitted.filter((e) => name in e).length;

// ---- state machine ----

test("state machine guards late and duplicate events", () => {
  const { apply, STATUS } = states;
  assert.equal(apply(STATUS.PENDING_PAYMENT, "payment_intent.succeeded"), STATUS.CONFIRMED);
  assert.equal(apply(STATUS.CONFIRMED, "payment_intent.payment_failed"), STATUS.CONFIRMED);
  assert.equal(apply(STATUS.PAYMENT_FAILED, "payment_intent.succeeded"), STATUS.CONFIRMED);
  assert.equal(apply(STATUS.CONFIRMED, "charge.refunded"), STATUS.REFUNDED);
  assert.equal(apply(STATUS.REFUNDED, "payment_intent.succeeded"), STATUS.REFUNDED);
  assert.equal(apply(STATUS.PENDING_PAYMENT, "charge.refunded"), STATUS.REFUNDED);
  assert.equal(apply(STATUS.CANCELLED, "payment_intent.succeeded"), STATUS.CANCELLED);
  assert.equal(apply(STATUS.CONFIRMED, "payment_intent.canceled"), STATUS.CONFIRMED);
  assert.equal(apply(STATUS.PENDING_PAYMENT, "customer.created"), STATUS.PENDING_PAYMENT);
});

// ---- metrics ----

test("metrics are valid CloudWatch embedded metric format", () => {
  metrics.webhookLatency(12.5, { eventType: "payment_intent.succeeded" });
  const doc = emitted.at(-1);
  const def = doc._aws.CloudWatchMetrics[0];
  assert.equal(typeof doc._aws.Timestamp, "number");
  assert.equal(def.Namespace, "RentRoll");
  assert.deepEqual(def.Dimensions, [["Service", "Environment"]]);
  assert.deepEqual(def.Metrics, [{ Name: "WebhookProcessingLatency", Unit: "Milliseconds" }]);
  assert.equal(doc.WebhookProcessingLatency, 12.5);
  for (const dim of def.Dimensions[0]) assert.equal(typeof doc[dim], "string");
});

// ---- booking creation ----

test("demo mode still confirms a booking straight away", async () => {
  payments.setProvider(null); // PAYMENTS_MODE is unset, so the mock provider is used
  const token = await userToken();
  const car = await newCar();
  const body = await book(token, car);
  assert.equal(body.status, "confirmed");
  const stored = await Booking.findById(body.bookingId).lean();
  assert.equal(stored.paymentMode, "mock");
  const carDoc = await Car.findById(car).lean();
  assert.equal(carDoc.bookedTimeSlots.length, 1);
  assert.equal(metricCount("BookingsCreated"), 1);
});

test("with a payment provider the booking waits for payment and holds the slot", async () => {
  const token = await userToken();
  const car = await newCar();
  const body = await book(token, car);
  assert.equal(body.status, "pending_payment");
  assert.match(body.paymentIntentId, /^pi_unit_/);
  assert.ok(body.clientSecret);
  const carDoc = await Car.findById(car).lean();
  assert.equal(carDoc.bookedTimeSlots[0].booking, String(body.bookingId));

  const fetched = await request(app).get(`/api/bookings/${body.bookingId}`).set("Authorization", `Bearer ${token}`).expect(200);
  assert.equal(fetched.body.status, "pending_payment");
  const other = await userToken("other@example.com");
  await request(app).get(`/api/bookings/${body.bookingId}`).set("Authorization", `Bearer ${other}`).expect(404);
});

test("a failed PaymentIntent creation leaves no booking behind", async () => {
  payments.setProvider({ mode: "broken", createPaymentIntent: async () => { throw new Error("stripe down"); } });
  const token = await userToken();
  const car = await newCar();
  await request(app)
    .post("/api/bookings/bookcar")
    .set("Authorization", `Bearer ${token}`)
    .send({ car, bookedTimeSlots: { from: "a", to: "b" }, totalAmount: 10 })
    .expect(502);
  assert.equal(await Booking.countDocuments(), 0);
  assert.equal((await Car.findById(car).lean()).bookedTimeSlots.length, 0);
});

// ---- webhook endpoint ----

test("webhook rejects missing, wrong-secret and tampered signatures", async () => {
  const token = await userToken();
  const b = await book(token, await newCar());
  const evt = event("payment_intent.succeeded", b.paymentIntentId, b.bookingId);

  await request(app).post("/webhooks/stripe").set("Content-Type", "application/json").send(JSON.stringify(evt)).expect(400);
  await send(evt, { secret: "whsec_wrong" }).expect(400);
  const payload = JSON.stringify(evt);
  const header = Stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET });
  await request(app).post("/webhooks/stripe").set("Content-Type", "application/json").set("Stripe-Signature", header)
    .send(payload.replace("4000", "1")).expect(400);

  assert.equal((await Booking.findById(b.bookingId)).status, "pending_payment");
  assert.equal(await ProcessedEvent.countDocuments(), 0);
  assert.equal(metricCount("WebhookSignatureRejected"), 3);
});

test("payment succeeded confirms once; redelivery is reported as a duplicate", async () => {
  const token = await userToken();
  const b = await book(token, await newCar());
  const evt = event("payment_intent.succeeded", b.paymentIntentId, b.bookingId);

  const first = await send(evt).expect(200);
  assert.equal(first.body.outcome, "applied");
  const again = await send(evt).expect(200);
  assert.equal(again.body.duplicate, true);

  const stored = await Booking.findById(b.bookingId).lean();
  assert.equal(stored.status, "confirmed");
  assert.deepEqual(stored.appliedEvents, [evt.id]);
  const record = await ProcessedEvent.findOne({ eventId: evt.id }).lean();
  assert.equal(record.deliveries, 2);
  assert.equal(metricCount("PaymentsSucceeded"), 1);
  assert.equal(metricCount("WebhookDuplicates"), 1);
  assert.equal(metricCount("WebhookProcessingLatency"), 2);
});

test("the /api prefix used on Vercel reaches the same handler", async () => {
  const token = await userToken();
  const b = await book(token, await newCar());
  await send(event("payment_intent.succeeded", b.paymentIntentId, b.bookingId), { path: "/api/webhooks/stripe" }).expect(200);
  assert.equal((await Booking.findById(b.bookingId)).status, "confirmed");
});

test("a late payment_failed cannot override confirmed, and failure releases the slot", async () => {
  const token = await userToken();
  const car = await newCar();
  const b = await book(token, car);
  const failed = event("payment_intent.payment_failed", b.paymentIntentId, b.bookingId);
  const succeeded = event("payment_intent.succeeded", b.paymentIntentId, b.bookingId);

  await send(succeeded).expect(200);
  const late = await send(failed).expect(200);
  assert.equal(late.body.outcome, "ignored");
  assert.equal((await Booking.findById(b.bookingId)).status, "confirmed");
  assert.equal((await Car.findById(car).lean()).bookedTimeSlots.length, 1);

  const b2 = await book(token, car);
  await send(event("payment_intent.payment_failed", b2.paymentIntentId, b2.bookingId)).expect(200);
  assert.equal((await Booking.findById(b2.bookingId)).status, "payment_failed");
  const slots = (await Car.findById(car).lean()).bookedTimeSlots.map((s) => s.booking);
  assert.deepEqual(slots, [String(b.bookingId)]);
});

test("a refund that arrives before the success event still wins", async () => {
  const token = await userToken();
  const car = await newCar();
  const b = await book(token, car);
  await send(event("charge.refunded", b.paymentIntentId, b.bookingId)).expect(200);
  await send(event("payment_intent.succeeded", b.paymentIntentId, b.bookingId)).expect(200);
  assert.equal((await Booking.findById(b.bookingId)).status, "refunded");
  assert.equal((await Car.findById(car).lean()).bookedTimeSlots.length, 0);
});

test("unknown event types and unknown payments are acknowledged and recorded", async () => {
  const unknownType = await send({ id: "evt_unit_customer", object: "event", type: "customer.created", data: { object: { id: "cus_1", object: "customer" } } }).expect(200);
  assert.equal(unknownType.body.outcome, "unhandled_type");
  const noBooking = await send(event("payment_intent.succeeded", "pi_nobody", "64b000000000000000000000")).expect(200);
  assert.equal(noBooking.body.outcome, "no_booking");
  assert.equal(await ProcessedEvent.countDocuments({ status: "processed" }), 2);
});

test("metadata cannot point an event at someone else's booking", async () => {
  const token = await userToken();
  const victim = await book(token, await newCar());
  // A PaymentIntent that isn't the victim's, claiming the victim's booking id.
  const res = await send(event("payment_intent.succeeded", "pi_attacker", victim.bookingId)).expect(200);
  assert.equal(res.body.outcome, "no_booking");
  assert.equal((await Booking.findById(victim.bookingId)).status, "pending_payment");
});

test("webhook answers 500 when no secret is configured", async () => {
  const saved = process.env.STRIPE_WEBHOOK_SECRET;
  delete process.env.STRIPE_WEBHOOK_SECRET;
  try {
    await request(app).post("/webhooks/stripe").send("{}").expect(500);
  } finally {
    process.env.STRIPE_WEBHOOK_SECRET = saved;
  }
});

// ---- health ----

test("liveness and readiness endpoints", async () => {
  await request(app).get("/healthz").expect(200, { status: "ok" });
  await request(app).get("/api/healthz").expect(200);
  await request(app).get("/readyz").expect(200, { status: "ready" });
});
