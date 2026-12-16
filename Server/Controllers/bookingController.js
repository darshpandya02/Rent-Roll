const { v4: uuidv4 } = require("uuid");
const Booking = require("../Models/bookingModel");
const Car = require("../Models/carModel");
const payments = require("../Payments/provider");
const { STATUS } = require("../Payments/bookingStates");
const { holdSlot, releaseSlot } = require("../Payments/slots");
const metrics = require("../Metrics/emf");

exports.bookCar = async (req, res) => {
  try {
    const { car: carId, bookedTimeSlots, totalMins, totalAmount, driverRequired, address } = req.body;
    if (!carId || !bookedTimeSlots || !bookedTimeSlots.from || !bookedTimeSlots.to) {
      return res.status(400).json({ error: "car and bookedTimeSlots.from/to are required" });
    }
    const car = await Car.findOne({ _id: carId });
    if (!car) {
      return res.status(404).json({ error: "Car not found" });
    }

    const provider = payments.current();
    const stripeFlow = provider.mode !== "mock";
    const amountCents = Math.round(Number(totalAmount || 0) * 100);
    if (stripeFlow && !(amountCents > 0)) {
      return res.status(400).json({ error: "totalAmount must be positive" });
    }

    // The booking always belongs to the signed-in user, whatever the client sent.
    const booking = new Booking({
      car: carId,
      user: req.user.id,
      bookedTimeSlots: { from: bookedTimeSlots.from, to: bookedTimeSlots.to },
      totalMins,
      totalAmount,
      driverRequired,
      address,
      paymentMode: stripeFlow ? "stripe" : "mock",
      status: stripeFlow ? STATUS.PENDING_PAYMENT : STATUS.CONFIRMED,
    });

    let clientSecret;
    if (stripeFlow) {
      // Save first so the PaymentIntent metadata can point at a real booking id.
      await booking.save();
      await holdSlot(booking);
      try {
        const pi = await provider.createPaymentIntent({
          bookingId: String(booking._id),
          userId: String(req.user.id),
          amountCents,
        });
        booking.stripePaymentIntentId = pi.id;
        booking.transactionId = pi.id;
        clientSecret = pi.clientSecret;
        await booking.save();
      } catch (err) {
        await releaseSlot(booking);
        await Booking.deleteOne({ _id: booking._id });
        console.error("payment intent creation failed", err.message);
        return res.status(502).json({ error: "Could not start payment" });
      }
    } else {
      // Demo mode: no card is charged.
      booking.transactionId = `mock_${uuidv4()}`;
      await booking.save();
      await holdSlot(booking);
    }

    metrics.bookingCreated({ paymentMode: booking.paymentMode });
    res.json({
      message: stripeFlow ? "Booking created, waiting for payment" : "Your booking is successful",
      bookingId: booking._id,
      status: booking.status,
      paymentIntentId: booking.stripePaymentIntentId,
      clientSecret,
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: "Internal server error" });
  }
};

exports.getAllBookings = async (req, res) => {
  try {
    // Admins see every booking; everyone else sees only their own.
    const filter = req.user.admin ? {} : { user: req.user.id };
    const bookings = await Booking.find(filter).populate("car").populate("user", "username email");
    res.send(bookings);
  } catch (error) {
    return res.status(400).json(error);
  }
};

exports.getBooking = async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id).lean();
    if (!booking || (!req.user.admin && String(booking.user) !== String(req.user.id))) {
      return res.status(404).json({ error: "Booking not found" });
    }
    res.json(booking);
  } catch (error) {
    return res.status(404).json({ error: "Booking not found" });
  }
};
