const mongoose = require('mongoose');

const ACTIVE_STATUSES = ['assigned', 'accepted', 'in_progress'];
const ALL_STATUSES = [...ACTIVE_STATUSES, 'completed', 'declined', 'released', 'cancelled'];

const historySchema = new mongoose.Schema(
  {
    status: String,
    at: { type: Date, default: Date.now },
    by: String, // 'admin' | 'vendor' | 'system'
    note: { type: String, default: '' },
  },
  { _id: false }
);

const paymentLedgerSchema = new mongoose.Schema(
  {
    totalOrderAmount: { type: Number, default: 0 },
    upfrontPaidOnline: { type: Number, default: 0 },
    cashDueFromCustomer: { type: Number, default: 0 },

    // Vendor confirmation at job completion
    paymentConfirmed: { type: Boolean, default: false },
    collectedAmount: { type: Number, default: 0 },
    collectionMode: {
      type: String,
      enum: ['none', 'cash', 'upi_to_vendor', 'online_paid', 'unpaid_dispute'],
      default: 'none',
    },
    confirmedAt: Date,
    paymentNote: { type: String, trim: true, maxlength: 500, default: '' },

    // 70% Vendor / 30% Platform split
    commissionRate: { type: Number, default: 30 }, // 30%
    platformCommission: { type: Number, default: 0 }, // 30% of totalOrderAmount
    vendorEarning: { type: Number, default: 0 }, // 70% of totalOrderAmount

    // Net settlement between Decoryy and Vendor:
    // netBalance = vendorEarning - collectedAmount
    // > 0 => Decoryy pays vendor | < 0 => Vendor owes Decoryy commission | 0 => Settled
    netBalance: { type: Number, default: 0 },
    settlementStatus: {
      type: String,
      enum: ['pending', 'settled', 'disputed'],
      default: 'pending',
    },
    settledAt: Date,
    settledNote: { type: String, default: '' },
  },
  { _id: false }
);

const orderAssignmentSchema = new mongoose.Schema(
  {
    order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true },
    seller: { type: mongoose.Schema.Types.ObjectId, ref: 'Seller', required: true },
    startAt: { type: Date, required: true },
    endAt: { type: Date, required: true },
    status: { type: String, enum: ALL_STATUSES, default: 'assigned' },
    active: { type: Boolean, default: true },
    notes: { type: String, trim: true, maxlength: 1000, default: '' },
    cancelReason: { type: String, trim: true, maxlength: 500, default: '' },
    assignedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
    history: [historySchema],
    payment: { type: paymentLedgerSchema, default: () => ({}) },
    completedAt: Date,
    releasedAt: Date,
  },
  { timestamps: true }
);

orderAssignmentSchema.pre('validate', function (next) {
  if (this.startAt && this.endAt && this.endAt <= this.startAt) {
    return next(new Error('endAt must be after startAt'));
  }
  next();
});

orderAssignmentSchema.index({ seller: 1, active: 1, startAt: 1, endAt: 1 });
orderAssignmentSchema.index({ order: 1, active: 1 }, { unique: true, partialFilterExpression: { active: true } });
orderAssignmentSchema.index({ seller: 1, createdAt: -1 });
orderAssignmentSchema.index({ status: 1, startAt: -1 });
orderAssignmentSchema.index({ seller: 1, status: 1, 'payment.settlementStatus': 1 });

const OrderAssignment =
  mongoose.models.OrderAssignment || mongoose.model('OrderAssignment', orderAssignmentSchema);

OrderAssignment.ACTIVE_STATUSES = ACTIVE_STATUSES;
OrderAssignment.ALL_STATUSES = ALL_STATUSES;
module.exports = OrderAssignment;