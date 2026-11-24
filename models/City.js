const mongoose = require('mongoose');

const CitySchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    unique: true,
    trim: true
  },
  state: {
    type: String,
    default: 'Bihar'
  },
  contactNumber: {
    type: String,
    default: '+917739873442',
    trim: true
  },
  isActive: {
    type: Boolean,
    default: true
  },
  dailyOrderLimit: {
    type: Number,
    default: 10,
    min: 0
  },
  isBookingOpen: {
    type: Boolean,
    default: true
  },
  createdAt: {
    type: Date,
    default: Date.now
  }
});

module.exports = mongoose.model('City', CitySchema);