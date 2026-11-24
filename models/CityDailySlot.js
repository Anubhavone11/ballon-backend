const mongoose = require('mongoose');

const CityDailySlotSchema = new mongoose.Schema(
  {
    city: {
      type: String,
      required: true,
      trim: true
    },
    date: {
      type: String, // Format: "YYYY-MM-DD" in IST
      required: true
    },
    maxSlots: {
      type: Number,
      required: true,
      min: 0
    },
    bookedCount: {
      type: Number,
      default: 0,
      min: 0
    },
    isClosed: {
      type: Boolean,
      default: false
    }
  },
  { timestamps: true }
);

CityDailySlotSchema.index({ city: 1, date: 1 }, { unique: true });

module.exports = mongoose.model('CityDailySlot', CityDailySlotSchema);