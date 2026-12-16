// Runs the full consistency harness as part of `npm test`. The standalone script
// (npm run webhooks:consistency) runs the same harness and writes the JSON report.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { MongoMemoryServer } = require("mongodb-memory-server");

let mongo, app, mongoose, models;

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri("rentroll-consistency");
  app = require("../server");
  mongoose = require("../Db/db");
  await mongoose.connectDb();
  models = {
    User: require("../Models/userModal"),
    Car: require("../Models/carModel"),
    Booking: require("../Models/bookingModel"),
    ProcessedEvent: require("../Models/processedEventModel"),
  };
  await models.ProcessedEvent.init();
  await models.Booking.init();
});

after(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

test("210 signed webhook transactions end in the expected booking states", async () => {
  const { runConsistency } = require("./harness/webhookConsistency");
  const result = await runConsistency({
    app,
    models,
    metrics: require("../Metrics/emf"),
    payments: require("../Payments/provider"),
    transactions: 210,
    seed: 42,
  });
  assert.deepEqual(result.mismatches, []);
  for (const [name, ok] of Object.entries(result.globalChecks)) assert.ok(ok, name);
  assert.equal(result.totals.transactions, 210);
  assert.ok(result.totals.duplicateDeliveries > 0);
  assert.ok(result.totals.outOfOrderTransactions > 0);
  assert.equal(result.passed, true);
});
