const mongoose = require("mongoose");
const { ALL_STATUSES, STATUS } = require("../Payments/bookingStates");

const bookingSchema = new mongoose.Schema(
  {
    car: { type: mongoose.Schema.Types.ObjectID, ref: "cars" },
    user: { type: mongoose.Schema.Types.ObjectID, ref: "users" },
    bookedTimeSlots: {
      from: { type: String },
      to: { type: String },
    },
    totalMins: { type: Number },
    totalAmount: { type: Number },
    transactionId: { type: String },
    driverRequired: { type: Boolean },
    address: { type: String },
    // Bookings made before payment states existed have no status and count as confirmed.
    status: { type: String, enum: ALL_STATUSES, default: STATUS.CONFIRMED, index: true },
    paymentMode: { type: String, enum: ["mock", "stripe"], default: "mock" },
    stripePaymentIntentId: { type: String, index: { unique: true, sparse: true } },
    // Stripe event ids that changed this booking, in the order they were applied.
    appliedEvents: [{ type: String }],
  },
  { timestamps: true }
);

const bookingModel = mongoose.model("bookings", bookingSchema);

module.exports = bookingModel;
