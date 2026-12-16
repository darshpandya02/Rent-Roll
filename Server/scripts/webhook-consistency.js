// Runs the webhook consistency harness against an in-memory MongoDB and writes
// the results to tests/results/webhook_consistency.json.
//
//   npm run webhooks:consistency                 # 280 transactions, default seed
//   TRANSACTIONS=500 SEED=7 npm run webhooks:consistency

const fs = require("fs");
const path = require("path");
const { MongoMemoryServer } = require("mongodb-memory-server");

async function main() {
  const mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri("rentroll-webhooks");
  process.env.METRICS_DISABLED = "true";

  const app = require("../server");
  const mongoose = require("../Db/db");
  await mongoose.connectDb();
  const models = {
    User: require("../Models/userModal"),
    Car: require("../Models/carModel"),
    Booking: require("../Models/bookingModel"),
    ProcessedEvent: require("../Models/processedEventModel"),
  };
  await models.ProcessedEvent.init(); // make sure the unique index exists before the run
  await models.Booking.init();

  const { runConsistency } = require("../tests/harness/webhookConsistency");
  const result = await runConsistency({
    app,
    models,
    metrics: require("../Metrics/emf"),
    payments: require("../Payments/provider"),
    transactions: Number(process.env.TRANSACTIONS || 280),
    seed: Number(process.env.SEED || 20231101),
    concurrency: Number(process.env.CONCURRENCY || 12),
  });

  const out = path.join(__dirname, "..", "tests", "results", "webhook_consistency.json");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(result, null, 2) + "\n");

  const t = result.totals;
  console.log(
    `${result.passed ? "PASS" : "FAIL"}: ${t.transactions} transactions, ${t.acceptedDeliveries} accepted deliveries ` +
      `(${t.duplicateDeliveries} duplicates), ${t.outOfOrderTransactions} out-of-order transactions, ` +
      `${t.signatureRejections} bad signatures rejected, ${t.mismatches} mismatches`
  );
  console.log(`final states: ${JSON.stringify(result.finalStates)}`);
  console.log(`wrote ${path.relative(process.cwd(), out)}`);

  await mongoose.disconnect();
  await mongo.stop();
  process.exit(result.passed ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
