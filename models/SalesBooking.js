const mongoose = require('mongoose');

const historySchema = new mongoose.Schema(
  {
    action: String,
    by: String, // 'salesman' | 'admin' | 'vendor'
    byName: String,
    note: String,
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

const salesBookingSchema = new mongoose.Schema(
  {
    customerName: { type: String, required: true, trim: true },
    customerPhone: { type: String, required: true, trim: true },
    address: { type: String, trim: true },
    city: { type: String, trim: true },
    mapLink: { type: String, trim: true },
    eventType: { type: String, trim: true },
    eventDate: { type: Date, required: true },
    eventTime: { type: String, trim: true },
    notes: { type: String, trim: true },

    totalAmount: { type: Number, default: 0, min: 0 },
    advancePaid: { type: Number, default: 0, min: 0 },

    status: { type: String, enum: ['Confirmed', 'Completed', 'Cancelled'], default: 'Confirmed' },
    cancelReason: { type: String, default: '' },
    completedAt: Date,

    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Salesman', required: true },
    assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'Seller', default: null },

    history: [historySchema],
  },
  { timestamps: true }
);

salesBookingSchema.index({ assignedTo: 1, eventDate: 1, status: 1 });
salesBookingSchema.index({ createdBy: 1, eventDate: -1 });

module.exports =
  mongoose.models.SalesBooking || mongoose.model('SalesBooking', salesBookingSchema);