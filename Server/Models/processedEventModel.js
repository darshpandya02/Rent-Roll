const mongoose = require("mongoose");

// One document per Stripe event id. The unique index is what makes webhook
// handling idempotent: a redelivered event fails the insert and is skipped.
const processedEventSchema = new mongoose.Schema(
  {
    eventId: { type: String, required: true, unique: true },
    type: { type: String, required: true },
    status: { type: String, enum: ["processing", "processed"], default: "processing" },
    bookingId: { type: String },
    outcome: { type: String }, // "applied" | "ignored" | "no_booking" | "unhandled_type"
    deliveries: { type: Number, default: 1 },
  },
  { timestamps: true }
);

module.exports = mongoose.model("processed_stripe_events", processedEventSchema);
