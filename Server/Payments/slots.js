const Car = require("../Models/carModel");
const { HOLDS_SLOT } = require("./bookingStates");

// Reserve the booking's time slot on its car. Safe to call twice: the filter
// skips cars that already hold a slot for this booking.
async function holdSlot(booking) {
  const id = String(booking._id);
  await Car.updateOne(
    { _id: String(booking.car), "bookedTimeSlots.booking": { $ne: id } },
    {
      $push: {
        bookedTimeSlots: {
          from: booking.bookedTimeSlots.from,
          to: booking.bookedTimeSlots.to,
          booking: id,
        },
      },
    }
  );
}

async function releaseSlot(booking) {
  await Car.updateOne(
    { _id: String(booking.car) },
    { $pull: { bookedTimeSlots: { booking: String(booking._id) } } }
  );
}

// Bring the car's reservation in line with the booking's current status.
async function syncSlot(booking) {
  if (HOLDS_SLOT.has(booking.status)) return holdSlot(booking);
  return releaseSlot(booking);
}

module.exports = { holdSlot, releaseSlot, syncSlot };
