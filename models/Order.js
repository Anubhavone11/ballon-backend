const mongoose = require('mongoose');

const cleanText = (v) => (typeof v === 'string' ? v.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim() : v);
const cleanDigits = (v) => {
  const d = String(v || '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) return d.slice(2);
  if (d.length === 11 && d.startsWith('0')) return d.slice(1);
  return d;
};

const orderItemSchema = new mongoose.Schema({
  productId: { type: String, required: false },
  name: { type: String, required: true, set: cleanText },
  price: { type: Number, required: true, min: 0 },
  quantity: { type: Number, required: true, min: 1 },
  image: { type: String, required: false, trim: true },
}, { _id: false });

const addOnSchema = new mongoose.Schema({
  name: { type: String, required: true, set: cleanText },
  price: { type: Number, required: true, min: 0 },
  quantity: { type: Number, default: 1, min: 1 },
  image: { type: String, default: '', trim: true }
}, { _id: false });

const orderHistorySchema = new mongoose.Schema({
  action: { type: String, required: true, trim: true },
  by: { type: String, required: true, trim: true }, // 'salesman' | 'admin' | 'vendor' | 'customer'
  byName: { type: String, default: '', set: cleanText },
  note: { type: String, default: '', set: cleanText },
  at: { type: Date, default: Date.now },
}, { _id: false });

const orderSchema = new mongoose.Schema({
  customOrderId: { type: String, unique: true, index: true, trim: true },
  customerName: { type: String, required: true, set: cleanText },
  email: { type: String, required: false, index: true, lowercase: true, trim: true },
  phone: { type: String, required: true, set: cleanDigits },
  whatsappPhone: { type: String, required: false, default: '', set: cleanDigits },

  address: {
    street: { type: String, required: true, set: cleanText },
    city: { type: String, required: false, default: '', set: cleanText },
    state: { type: String, required: false, default: '', set: cleanText },
    pincode: { type: String, required: false, default: '000000', trim: true },
    country: { type: String, required: false, default: 'India', set: cleanText },
    location: {
      type: {
        type: String,
        enum: ['Point'],
        required: false
      },
      coordinates: {
        type: [Number],
        required: false
      }
    }
  },
  mapLink: { type: String, required: false, default: '', trim: true },

  scheduledDelivery: { type: Date, required: false },
  timeSlot: { type: String, required: false, default: '', set: cleanText },
  slotReserved: { type: Boolean, default: false },

  items: {
    type: [orderItemSchema],
    validate: {
      validator: (arr) => Array.isArray(arr) && arr.length > 0,
      message: 'An order must contain at least one item.'
    }
  },
  addOns: [addOnSchema],

  // Manual / Salesman Decoration Details
  occasion: { type: String, required: false, default: '', set: cleanText },
  decorationDetails: { type: String, required: false, default: '', set: cleanText },
  balloonColours: { type: String, required: false, default: '', set: cleanText },
  otherChanges: { type: String, required: false, default: '', set: cleanText },
  referenceImage: { type: String, required: false, default: '', trim: true },

  totalAmount: { type: Number, required: true, min: 0 },
  shippingCost: { type: Number, default: 0, min: 0 },
  codExtraCharge: { type: Number, default: 0, min: 0 },
  finalTotal: { type: Number, default: 0, min: 0 },

  paymentMethod: { type: String, required: true, trim: true }, // 'cod' | 'online' | 'phonepe' | 'UPI' | 'Cash' | 'Other'
  orderStatus: {
    type: String,
    default: 'processing',
    enum: ['processing', 'confirmed', 'manufacturing', 'shipped', 'delivered', 'cancelled']
  },
  paymentStatus: {
    type: String,
    required: true,
    enum: ['pending', 'completed', 'failed', 'pending_upfront', 'refund_pending', 'refunded']
  },

  cancelledAt: { type: Date },
  cancelReason: { type: String, default: '', set: cleanText },
  // 'system' = auto-cancelled because an online payment failed
  cancelledBy: { type: String, enum: ['admin', 'customer', 'salesman', 'system'] },

  upfrontAmount: { type: Number, default: 0, min: 0 },
  remainingAmount: { type: Number, default: 0, min: 0 },

  // Separate Salesman vs Vendor Collection Tracking
  salesmanAdvance: { type: Number, default: 0, min: 0 },
  collectedFromVendor: { type: Boolean, default: false },
  collectedFromVendorAt: { type: Date, default: null },

  sellerToken: { type: String, required: false },
  commission: { type: Number, default: 0 },
  transactionId: { type: String, required: false },
  phonepeMerchantOrderId: { type: String, required: false, index: true },
  // Every PhonePe attempt id, so a payment made on ANY attempt finds this order
  phonepeMerchantOrderIds: { type: [String], default: [], index: true },
  couponCode: { type: String, required: false },
  idempotencyKey: { type: String, required: false, sparse: true, unique: true },

  // Attribution & Ground Team Assignment
  source: { type: String, enum: ['web', 'salesman'], default: 'web', index: true },
  createdBySalesman: { type: mongoose.Schema.Types.ObjectId, ref: 'Salesman', default: null, index: true },
  assignedVendor: { type: mongoose.Schema.Types.ObjectId, ref: 'Seller', default: null, index: true },
  completedAt: { type: Date, default: null },
  history: { type: [orderHistorySchema], default: [] },
}, { timestamps: true });

// Auto-normalize messy salesman inputs before saving
orderSchema.pre('validate', function (next) {
  // 1. Default whatsappPhone to phone if empty
  if (!this.whatsappPhone && this.phone) {
    this.whatsappPhone = this.phone;
  }

  // 2. Extract 6-digit Indian pincode from address.street if pincode is missing/'000000'
  if (this.address?.street && (!this.address.pincode || this.address.pincode === '000000')) {
    const pinMatch = this.address.street.match(/\b[1-9]\d{5}\b/);
    if (pinMatch) this.address.pincode = pinMatch[0];
  }

  // 3. Sanitize mapLink (keep only valid http/https URLs; discard random text)
  if (this.mapLink && !/^https?:\/\//i.test(this.mapLink)) {
    this.mapLink = '';
  }

  // 4. Normalize incomplete AM/PM in timeSlot (e.g. "11:00 AM - 1:00" -> "11:00 AM - 1:00 PM")
  if (this.timeSlot) {
    this.timeSlot = this.timeSlot.replace(
      /\b(1[0-2]|[1-9])(?::([0-5]\d))?\s*(AM|PM)\s*[-–to]+\s*(1[0-2]|[1-9])(?::([0-5]\d))?\s*$/i,
      (_, h1, m1 = '00', mer1, h2, m2 = '00') => {
        const startMer = mer1.toUpperCase();
        const endMer = startMer === 'AM' && Number(h2) < Number(h1) ? 'PM' : startMer;
        return `${h1}:${m1} ${startMer} - ${h2}:${m2} ${endMer}`;
      }
    );
  }

  // 5. Keep totals & salesman paymentStatus consistent
  const total = Number(this.totalAmount || 0);
  if (!this.finalTotal || this.finalTotal < total) {
    this.finalTotal = total;
  }
  if (this.source === 'salesman') {
    const paid = Math.min(Math.max(0, Number(this.upfrontAmount || 0)), this.finalTotal);
    this.upfrontAmount = paid;
    this.remainingAmount = Math.max(0, this.finalTotal - paid);

    // Lock in initial salesman advance on creation so vendor updates never overwrite it
    if (this.isNew && (!this.salesmanAdvance || this.salesmanAdvance === 0)) {
      this.salesmanAdvance = paid;
    }

    if (!['refund_pending', 'refunded', 'failed'].includes(this.paymentStatus)) {
      this.paymentStatus =
        this.remainingAmount === 0 && this.finalTotal > 0
          ? 'completed'
          : paid > 0
          ? 'pending_upfront'
          : 'pending';
    }
  }

  next();
});

orderSchema.virtual('itemCount').get(function () {
  return (this.items || []).reduce((sum, i) => sum + (i.quantity || 0), 0);
});
orderSchema.set('toObject', { virtuals: true });
orderSchema.set('toJSON', { virtuals: true });

orderSchema.index({ 'items.productId': 1 });
orderSchema.index({ 'address.location': '2dsphere' });
orderSchema.index({ createdBySalesman: 1, scheduledDelivery: -1 });
orderSchema.index({ assignedVendor: 1, scheduledDelivery: 1, orderStatus: 1 });

module.exports = mongoose.models.Order || mongoose.model('Order', orderSchema);