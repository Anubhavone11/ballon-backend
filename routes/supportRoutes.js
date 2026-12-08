const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const Order = require('../models/Order');
const Booking = require('../models/Booking');
const SupportTicket = require('../models/SupportTicket');

let User = null;
try { User = require('../models/User'); } catch { User = null; }

const router = express.Router();
const SUPPORT_SECRET = process.env.SUPPORT_JWT_SECRET;
const CUSTOMER_SECRET = process.env.JWT_SECRET;

const cleanDigits = (v) => {
  const d = String(v || '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) return d.slice(2);
  if (d.length === 11 && d.startsWith('0')) return d.slice(1);
  return d;
};

const shortId = (id) => String(id).slice(-6).toUpperCase();
const cleanRef = (v) => String(v || '').trim().replace(/^#/, '').slice(0, 60);

// ── Bookings: only these fields are read. Decorator identity, GPS location,
// transaction ids, routing data and feedback are never selected. ──
const BOOKING_FIELDS = [
  'status', 'bookingType', 'scheduledTime',
  'serviceDetails.decorType', 'serviceDetails.eventType', 'serviceDetails.guestCount',
  'pickupLocation.address', 'pickupLocation.city',
  'estimatedPrice', 'finalPrice', 'paymentStatus', 'paymentMethod',
  'sellerId', 'acceptedAt', 'completedAt', 'cancelledAt', 'cancellationReason',
  'createdAt',
].join(' ');

const toPublicBooking = (b) => ({
  type: 'booking',
  bookingId: shortId(b._id),
  status: b.status,
  bookingType: b.bookingType,
  eventDate: b.scheduledTime || null,
  decorType: b.serviceDetails?.decorType || null,
  occasion: b.serviceDetails?.eventType || null,
  guestCount: b.serviceDetails?.guestCount || null,
  venue: b.pickupLocation?.address || null,
  city: b.pickupLocation?.city || null,
  estimatedPrice: b.estimatedPrice || 0,
  finalPrice: b.finalPrice || 0,
  paymentStatus: b.paymentStatus,
  paymentMethod: b.paymentMethod || null,
  decoratorAssigned: Boolean(b.sellerId),
  cancelledAt: b.cancelledAt || null,
  cancellationReason: b.cancellationReason || null,
  completedAt: b.completedAt || null,
  placedOn: b.createdAt,
});

// ── Orders ──
const ORDER_FIELDS = [
  'customOrderId', 'orderStatus', 'paymentStatus', 'paymentMethod',
  'scheduledDelivery', 'timeSlot', 'occasion', 'decorationDetails',
  'items', 'addOns', 'address.city', 'totalAmount', 'finalTotal',
  'upfrontAmount', 'remainingAmount', 'cancelledAt', 'cancelReason', 'createdAt',
].join(' ');

const toPublicOrder = (o) => ({
  type: 'order',
  orderId: o.customOrderId || shortId(o._id),
  status: o.orderStatus,
  paymentStatus: o.paymentStatus,
  paymentMethod: o.paymentMethod,
  eventDate: o.scheduledDelivery || null,
  timeSlot: o.timeSlot || null,
  occasion: o.occasion || null,
  decorationDetails: o.decorationDetails || null,
  city: o.address?.city || null,
  items: (o.items || []).map((i) => ({ name: i.name, quantity: i.quantity, price: i.price })),
  addOns: (o.addOns || []).map((a) => ({ name: a.name, quantity: a.quantity, price: a.price })),
  totalAmount: o.finalTotal || o.totalAmount,
  amountPaid: o.upfrontAmount || 0,
  amountRemaining: o.remainingAmount || 0,
  cancelledAt: o.cancelledAt || null,
  cancelReason: o.cancelReason || null,
  placedOn: o.createdAt,
});

// ── Auth ──
async function requireCustomer(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.split(' ')[1] : null;
  if (!token) return res.status(401).json({ success: false, message: 'Please log in.' });
  try {
    const decoded = jwt.verify(token, CUSTOMER_SECRET);
    if (decoded.isAdmin || decoded.role === 'admin') throw new Error('admin token');
    if (!decoded.id) throw new Error('no id');

    let phone = cleanDigits(decoded.phone);
    if (phone.length !== 10 && User) {
      const u = await User.findById(decoded.id).select('phone').lean();
      phone = cleanDigits(u?.phone);
    }
    req.customerId = String(decoded.id);
    req.customerPhone = phone.length === 10 ? phone : '';
    next();
  } catch {
    res.status(401).json({ success: false, message: 'Session expired. Please log in again.' });
  }
}

function requireSupportToken(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.split(' ')[1] : null;
  if (!token) return res.status(401).json({ success: false, code: 'NO_TOKEN' });
  try {
    const p = jwt.verify(token, SUPPORT_SECRET);
    if (p.scope !== 'support' || !p.userId) throw new Error('bad token');
    req.supportUserId = p.userId;
    req.supportPhone = p.phone || '';
    next();
  } catch (e) {
    res.status(401).json({
      success: false,
      code: e.name === 'TokenExpiredError' ? 'SESSION_EXPIRED' : 'INVALID_TOKEN',
      message: 'Support session expired. Ask the customer to refresh the page.',
    });
  }
}

// Ownership: bookings by userId, orders by phone. Both values come from the signed token.
const bookingOwner = (req) => ({ userId: req.supportUserId });
const orderOwner = (req) => (req.supportPhone ? { phone: req.supportPhone } : { _id: null });

// Finds ONE booking owned by this customer, by full id or by the 6-char short id
async function findOwnedBooking(req, ref, fields) {
  if (mongoose.isValidObjectId(ref) && String(ref).length === 24) {
    return Booking.findOne({ ...bookingOwner(req), _id: ref }).select(fields).lean();
  }
  if (/^[a-f0-9]{6}$/i.test(ref)) {
    // Scoped to this customer's own bookings first, so another customer's id can never match
    const mine = await Booking.find(bookingOwner(req)).select('_id').sort({ createdAt: -1 }).limit(200).lean();
    const hit = mine.find((b) => String(b._id).toUpperCase().endsWith(ref.toUpperCase()));
    if (!hit) return null;
    return Booking.findOne({ ...bookingOwner(req), _id: hit._id }).select(fields).lean();
  }
  return null;
}

async function findOwnedOrder(req, ref, fields) {
  const q = [{ customOrderId: ref }];
  if (mongoose.isValidObjectId(ref) && String(ref).length === 24) q.push({ _id: ref });
  let order = await Order.findOne({ ...orderOwner(req), $or: q }).select(fields).lean();
  if (!order && /^[a-f0-9]{6}$/i.test(ref)) {
    const mine = await Order.find(orderOwner(req)).select('_id').sort({ createdAt: -1 }).limit(200).lean();
    const hit = mine.find((o) => String(o._id).toUpperCase().endsWith(ref.toUpperCase()));
    if (hit) order = await Order.findOne({ ...orderOwner(req), _id: hit._id }).select(fields).lean();
  }
  return order;
}

// 1) React calls this after login
router.get('/session', requireCustomer, (req, res) => {
  const supportToken = jwt.sign(
    { userId: req.customerId, phone: req.customerPhone, scope: 'support' },
    SUPPORT_SECRET,
    { expiresIn: '30m' }
  );
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, supportToken, expiresInSeconds: 1800 });
});

// 2) Botpress tools
router.get('/my-bookings', requireSupportToken, async (req, res) => {
  try {
    const [bookings, orders] = await Promise.all([
      Booking.find(bookingOwner(req)).select(BOOKING_FIELDS).sort({ createdAt: -1 }).limit(10).lean(),
      Order.find(orderOwner(req)).select(ORDER_FIELDS).sort({ createdAt: -1 }).limit(10).lean(),
    ]);
    res.json({
      success: true,
      bookings: bookings.map(toPublicBooking),
      orders: orders.map(toPublicOrder),
    });
  } catch (err) {
    console.error('[SUPPORT my-bookings]', err.message);
    res.status(500).json({ success: false, message: 'Could not fetch bookings.' });
  }
});

router.get('/booking/:ref', requireSupportToken, async (req, res) => {
  try {
    const ref = cleanRef(req.params.ref);
    const booking = await findOwnedBooking(req, ref, BOOKING_FIELDS);
    if (booking) return res.json({ success: true, booking: toPublicBooking(booking) });

    const order = await findOwnedOrder(req, ref, ORDER_FIELDS);
    if (order) return res.json({ success: true, booking: toPublicOrder(order) });

    res.status(404).json({ success: false, message: 'Booking not found.' });
  } catch (err) {
    console.error('[SUPPORT booking]', err.message);
    res.status(500).json({ success: false, message: 'Could not fetch booking.' });
  }
});

router.post('/create-ticket', requireSupportToken, async (req, res) => {
  try {
    const { bookingId, issue, type } = req.body || {};
    if (!issue || !String(issue).trim()) {
      return res.status(400).json({ success: false, message: 'Issue description is required.' });
    }

    let ref = null;
    if (bookingId) {
      const id = cleanRef(bookingId);
      const b = await findOwnedBooking(req, id, '_id');
      if (b) ref = shortId(b._id);
      else {
        const o = await findOwnedOrder(req, id, 'customOrderId');
        if (!o) return res.status(404).json({ success: false, message: 'Booking not found.' });
        ref = o.customOrderId || shortId(o._id);
      }
    }

    const recent = await SupportTicket.countDocuments({
      user: req.supportUserId,
      createdAt: { $gte: new Date(Date.now() - 60 * 60 * 1000) },
    });
    if (recent >= 5) {
      return res.status(429).json({ success: false, message: 'Too many tickets. Our team will contact you.' });
    }

    const ticket = await SupportTicket.create({
      user: req.supportUserId,
      bookingId: ref,
      type: ['complaint', 'refund', 'cancellation', 'payment', 'other'].includes(type) ? type : 'other',
      issue: String(issue).trim().slice(0, 1000),
    });
    res.json({ success: true, ticketId: String(ticket._id) });
  } catch (err) {
    console.error('[SUPPORT create-ticket]', err.message);
    res.status(500).json({ success: false, message: 'Could not create ticket.' });
  }
});

module.exports = router;