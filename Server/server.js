const express = require("express");
const path = require("path");
const app = express();
const dbConnection = require("./Db/db");

var cors = require("cors");
app.use(cors());

app.set("trust proxy", 1);

// Liveness: the process is up and serving. Deliberately does not touch Mongo,
// so a database blip doesn't get every pod restarted at once.
const healthz = (req, res) => res.json({ status: "ok" });
app.get("/healthz", healthz);
app.get("/api/healthz", healthz);

// Readiness: only take traffic once the Mongo connection is usable.
const readyz = async (req, res) => {
  try {
    await Promise.race([
      dbConnection.connectDb(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 2000)),
    ]);
    await dbConnection.connection.db.admin().ping();
    res.json({ status: "ready" });
  } catch (err) {
    res.status(503).json({ status: "not ready" });
  }
};
app.get("/readyz", readyz);
app.get("/api/readyz", readyz);

// Make sure the (cached) Mongo connection is ready before handling API calls.
app.use(async (req, res, next) => {
  try {
    await dbConnection.connectDb();
    next();
  } catch (err) {
    res.status(500).json({ error: "Database connection failed" });
  }
});

const port = process.env.PORT || 4000;

// Stripe webhooks need the raw body, so they go in before express.json().
// /api/webhooks/stripe is the path on Vercel, /webhooks/stripe behind the EKS ingress.
app.use("/webhooks/", require("./Routes/webhookRoutes"));
app.use("/api/webhooks/", require("./Routes/webhookRoutes"));

app.use(express.json());

app.get("/", (req, res) => {
  res.send("Hello!");
});

app.use("/api/cars/", require("./Routes/carsRoutes"));
//refresh error
app.use("/booking/api/cars/", require("./Routes/carsRoutes"));
app.use("/editcar/api/cars/", require("./Routes/carsRoutes"));
app.use("/api/users/", require("./Routes/usersRoutes"));
app.use("/api/auth/", require("./Routes/authRoutes"));
app.use("/booking/api/bookings/", require("./Routes/bookingsRoute"));
app.use("/api/bookings/", require("./Routes/bookingsRoute"));
// if (process.env.NODE_ENV === "production") {
//   app.use(express.static("client/build"));

//   app.get("*", (req, res) => {
//     res.sendFile(path.resolve(__dirname, "client", "build", "index.html"));
//   });
// }
// Long-running mode (Docker / Kubernetes / local). On Vercel this file is only
// required by api/index.js, so it never listens there.
function start() {
  const server = app.listen(port, () => {
    console.log(`Server is running at port: ${port} `);
  });
  // Let in-flight requests finish when Kubernetes sends SIGTERM during a rollout.
  const shutdown = (signal) => {
    console.log(`${signal} received, draining connections`);
    server.close(async () => {
      await dbConnection.disconnect().catch(() => {});
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  return server;
}

if (require.main === module) {
  start();
}

module.exports = app;
module.exports.start = start;

