const mongoose = require('mongoose');
const Order = require('../models/Order');
const OrderAssignment = require('../models/OrderAssignment');
const Salesman = require('../models/Salesman');
const City = require('../models/City');
const Seller = require('../models/Seller');

const POPULATE_SELLER = 'name businessPhone phone city';
const SELLER_ACTIVE_FILTER = {
  $or: [{ approved: true }, { isApproved: true }],
  blocked: { $ne: true },
  isBlocked: { $ne: true },
};

// IST-safe YYYY-MM-DD helper
const toISTDateStr = (input) => {
  if (!input) return '';
  if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.trim())) return input.trim();
  const d = new Date(input);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
};

// IST day range [00:00:00 IST, 23:59:59.999 IST] in UTC Date objects
const dayRange = (dateStr) => {
  const clean = toISTDateStr(dateStr);
  if (!clean) return null;
  const start = new Date(`${clean}T00:00:00+05:30`);
  const end = new Date(`${clean}T23:59:59.999+05:30`);
  return { $gte: start, $lte: end };
};

const rangeFilter = (from, to) => {
  if (!from && !to) return null;
  const r = {};
  if (from) {
    const s = toISTDateStr(from);
    if (s) r.$gte = new Date(`${s}T00:00:00+05:30`);
  }
  if (to) {
    const e = toISTDateStr(to);
    if (e) r.$lte = new Date(`${e}T23:59:59.999+05:30`);
  }
  return Object.keys(r).length ? r : null;
};

// Map UI status <-> Order.orderStatus (case-safe)
const STATUS_TO_ORDER = {
  Confirmed: ['processing', 'confirmed', 'manufacturing', 'shipped', 'Processing', 'Confirmed', 'Manufacturing', 'Shipped'],
  Completed: ['delivered', 'Delivered', 'completed', 'Completed'],
  Cancelled: ['cancelled', 'Cancelled'],
};

const orderStatusToLabel = (s) => {
  const v = String(s || '').trim().toLowerCase();
  if (v === 'delivered' || v === 'completed') return 'Completed';
  if (v === 'cancelled') return 'Cancelled';
  return 'Confirmed';
};

// Sellers already holding an active Order OR OrderAssignment on that IST date
const busySellerIds = async (dateInput, excludeOrderId = null) => {
  const range = dayRange(dateInput);
  if (!range) return [];

  const q = {
    scheduledDelivery: range,
    orderStatus: { $in: STATUS_TO_ORDER.Confirmed },
    assignedVendor: { $ne: null },
  };
  if (excludeOrderId) q._id = { $ne: excludeOrderId };

  const aq = {
    active: true,
    status: { $in: OrderAssignment.ACTIVE_STATUSES },
    startAt: { $lte: range.$lte },
    endAt: { $gte: range.$gte },
  };
  if (excludeOrderId) aq.order = { $ne: excludeOrderId };

  const [orderSellerIds, assignmentSellerIds] = await Promise.all([
    Order.distinct('assignedVendor', q),
    OrderAssignment.distinct('seller', aq),
  ]);

  return Array.from(new Set([...orderSellerIds, ...assignmentSellerIds].map(String)));
};

// Enrich an array of Order docs with active/completed OrderAssignment seller & status
const attachAssignments = async (orders) => {
  const list = Array.isArray(orders) ? orders : [orders];
  if (!list.length) return [];

  const ids = list.map((o) => o._id);
  const assignments = await OrderAssignment.find({
    order: { $in: ids },
    status: { $in: [...OrderAssignment.ACTIVE_STATUSES, 'completed'] },
  })
    .sort({ active: -1, createdAt: -1 })
    .populate('seller', POPULATE_SELLER)
    .lean();

  const byOrder = new Map();
  assignments.forEach((a) => {
    const k = String(a.order);
    if (!byOrder.has(k)) byOrder.set(k, a);
  });

  return list.map((doc) => {
    const o = doc && doc.toObject ? doc.toObject() : { ...doc };
    const a = byOrder.get(String(o._id));
    if (a?.seller) {
      o.assignedVendor = a.seller;
      o.assignmentStatus = a.status;
    }
    return o;
  });
};

// Check city slot capacity, active bookings (Web + Salesman), and Free vs Busy Ground Team
const getCityDateAvailability = async (cityName, dateStr) => {
  const range = dayRange(dateStr);
  if (!range) return { error: 'Invalid date.' };

  const cleanCity = String(cityName || '').trim();
  const cityRx = cleanCity
    ? new RegExp(`^${cleanCity.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
    : null;

  const orderFilter = {
    scheduledDelivery: range,
    orderStatus: { $nin: ['cancelled', 'Cancelled'] },
    ...(cityRx ? { 'address.city': cityRx } : {}),
  };

  const [cityDoc, rawDayOrders, sellers, activeAssignments] = await Promise.all([
    cityRx ? City.findOne({ name: cityRx }).lean() : Promise.resolve(null),
    Order.find(orderFilter)
      .populate('assignedVendor', POPULATE_SELLER)
      .populate('createdBySalesman', 'name')
      .select('customOrderId customerName address timeSlot occasion orderStatus source assignedVendor createdBySalesman')
      .sort({ scheduledDelivery: 1 })
      .lean(),
    Seller.find({ ...SELLER_ACTIVE_FILTER, ...(cityRx ? { city: cityRx } : {}) })
      .select(POPULATE_SELLER)
      .lean(),
    OrderAssignment.find({
      status: { $in: [...OrderAssignment.ACTIVE_STATUSES, 'completed'] },
      startAt: { $lte: range.$lte },
      endAt: { $gte: range.$gte },
    })
      .sort({ active: -1, createdAt: -1 })
      .populate('seller', POPULATE_SELLER)
      .populate('order', 'customOrderId address timeSlot occasion source')
      .lean(),
  ]);

  const assignmentByOrderId = new Map();
  activeAssignments.forEach((a) => {
    if (a.order?._id && a.seller) {
      const k = String(a.order._id);
      if (!assignmentByOrderId.has(k)) assignmentByOrderId.set(k, a.seller);
    }
  });

  const busyMap = new Map();
  rawDayOrders.forEach((o) => {
    const vendor = assignmentByOrderId.get(String(o._id)) || o.assignedVendor;
    if (vendor?._id) {
      busyMap.set(String(vendor._id), {
        vendor: { ...vendor, phone: vendor.businessPhone || vendor.phone || '' },
        orderId: o.customOrderId,
        timeSlot: o.timeSlot || 'Scheduled',
        city: o.address?.city || '',
        occasion: o.occasion || 'Event Decoration',
        source: o.source || 'web',
      });
    }
  });

  activeAssignments.forEach((a) => {
    if (a.active && a.seller?._id && !busyMap.has(String(a.seller._id))) {
      if (cityRx && a.seller.city && !cityRx.test(a.seller.city)) return;
      busyMap.set(String(a.seller._id), {
        vendor: { ...a.seller, phone: a.seller.businessPhone || a.seller.phone || '' },
        orderId: a.order?.customOrderId || 'Job',
        timeSlot: a.order?.timeSlot || 'Scheduled',
        city: a.order?.address?.city || a.seller?.city || '',
        occasion: a.order?.occasion || 'Decoration',
        source: a.order?.source || 'web',
      });
    }
  });

  const availableSellers = sellers
    .filter((s) => !busyMap.has(String(s._id)))
    .map((s) => ({ ...s, phone: s.businessPhone || s.phone || '' }));
  const busyVendors = Array.from(busyMap.values());

  const maxSlots =
    Number(cityDoc?.maxOrdersPerDay) ||
    Number(cityDoc?.dailySlotLimit) ||
    Number(process.env.MAX_BOOKINGS_PER_DAY) ||
    10;

  const bookedCount = rawDayOrders.length;
  const remaining = Math.max(0, maxSlots - bookedCount);

  return {
    city: cityDoc?.name || cleanCity || 'All Cities',
    date: toISTDateStr(dateStr),
    maxSlots,
    bookedCount,
    remaining,
    isOpen: remaining > 0,
    freeVendors: availableSellers.length,
    available: availableSellers,
    busyVendors,
    busyCount: busyVendors.length,
    dayBookings: rawDayOrders.map((o) => {
      const assigned = assignmentByOrderId.get(String(o._id)) || o.assignedVendor || null;
      return {
        id: String(o._id),
        customOrderId: o.customOrderId,
        customerLabel: o.source === 'salesman' ? o.customerName : 'Website Order',
        source: o.source || 'web',
        city: o.address?.city || '',
        timeSlot: o.timeSlot || 'Full Day / Scheduled',
        occasion: o.occasion || 'Decoration',
        status: orderStatusToLabel(o.orderStatus),
        assignedTo: assigned
          ? { ...assigned, phone: assigned.businessPhone || assigned.phone || '' }
          : null,
        bookedBy: o.createdBySalesman?.name || 'Website',
      };
    }),
  };
};

// Extract initial advance collected directly by salesman (never overwritten by vendor collection)
const resolveSalesmanAdvance = (o, totalAmount, isVendorPaid) => {
  if (typeof o.salesmanAdvance === 'number' && !Number.isNaN(o.salesmanAdvance)) {
    return Math.min(totalAmount, Math.max(0, o.salesmanAdvance));
  }
  if (Array.isArray(o.history)) {
    const payEntries = o.history.filter((h) => h.by === 'salesman' && h.action === 'payment' && h.note);
    if (payEntries.length > 0) {
      const m = String(payEntries[payEntries.length - 1].note).match(/₹\s*(\d+(?:\.\d+)?)/);
      if (m) return Math.min(totalAmount, Math.max(0, Number(m[1])));
    }
  }
  const upfront = Number(o.upfrontAmount || 0);
  if (isVendorPaid && !o.collectedFromVendor && upfront >= totalAmount) {
    return 0;
  }
  return Math.min(totalAmount, Math.max(0, upfront));
};

// Unified Clickable Template DTO
const toTemplate = (doc) => {
  const o = doc && doc.toObject ? doc.toObject() : doc;
  const callDigits = String(o.phone || '').replace(/\D/g, '');
  const waDigits = String(o.whatsappPhone || o.phone || '').replace(/\D/g, '');
  const waFormatted = waDigits.length === 10 ? `91${waDigits}` : waDigits;

  const fullAddress = [o.address?.street, o.address?.city, o.address?.pincode]
    .filter(Boolean)
    .join(', ');
  const mapUrl =
    o.mapLink ||
    (fullAddress ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(fullAddress)}` : null);

  const totalAmount = Number(o.finalTotal || o.totalAmount || 0);
  const rawPay = String(o.paymentStatus || '').trim().toLowerCase();
  const isPaid = rawPay === 'completed' || rawPay === 'paid';

  // Customer-level payment figures (for Vendor & Admin order views)
  const advancePaid = isPaid ? totalAmount : Number(o.upfrontAmount || 0);
  const balance = isPaid ? 0 : Math.max(0, totalAmount - advancePaid);

  // Separate Salesman vs Vendor collection tracking
  const salesmanAdvance = resolveSalesmanAdvance(o, totalAmount, isPaid);
  const vendorDue = Math.max(0, totalAmount - salesmanAdvance);
  const vendorCollectedCustomer = Boolean(
    isPaid || o.fullPaymentCollected || (vendorDue > 0 && Number(o.remainingAmount ?? vendorDue) === 0)
  );
  const collectedFromVendor = vendorDue === 0 ? true : Boolean(o.collectedFromVendor);
  const salesmanCollected = salesmanAdvance + (collectedFromVendor ? vendorDue : 0);
  const pendingFromVendor = vendorCollectedCustomer && !collectedFromVendor ? vendorDue : 0;
  const pendingFromCustomer = !vendorCollectedCustomer ? vendorDue : 0;

  let paymentLabel = 'Pending';
  if (isPaid || (totalAmount > 0 && balance === 0)) {
    paymentLabel = 'Paid';
  } else if (advancePaid > 0) {
    paymentLabel = 'Partially Paid';
  }

  const assigned = o.assignedVendor
    ? {
        ...o.assignedVendor,
        phone: o.assignedVendor.businessPhone || o.assignedVendor.phone || '',
      }
    : null;

  return {
    id: String(o._id),
    _id: o._id,
    customOrderId: o.customOrderId,
    customerName: o.customerName,
    customerPhone: o.phone,
    customerWhatsapp: o.whatsappPhone || o.phone,
    city: o.address?.city || '',
    address: o.address?.street || '',
    mapLink: o.mapLink || '',
    eventDate: toISTDateStr(o.scheduledDelivery),
    timeSlot: o.timeSlot || '',
    occasion: o.occasion || o.items?.[0]?.name || '',
    details: o.decorationDetails || '',
    balloonColours: o.balloonColours || '',
    otherChanges: o.otherChanges || '',
    referenceImage: o.referenceImage || o.items?.[0]?.image || '',
    totalAmount,
    advancePaid,
    balance,
    salesmanAdvance,
    salesmanCollected,
    vendorDue,
    vendorCollectedCustomer,
    collectedFromVendor,
    collectedFromVendorAt: o.collectedFromVendorAt || null,
    pendingFromVendor,
    pendingFromCustomer,
    paymentMode: o.paymentMethod,
    paymentStatus: paymentLabel,
    rawPaymentStatus: o.paymentStatus,
    status: orderStatusToLabel(o.orderStatus),
    rawOrderStatus: o.orderStatus,
    assignmentStatus: o.assignmentStatus || (assigned ? 'assigned' : null),
    cancelReason: o.cancelReason || '',
    createdBy: o.createdBySalesman || null,
    assignedTo: assigned,
    history: o.history || [],
    createdAt: o.createdAt,
    links: {
      call: callDigits ? `tel:${callDigits}` : null,
      whatsapp: waFormatted ? `https://wa.me/${waFormatted}` : null,
      map: mapUrl,
    },
  };
};

// Real-time socket ping
const ping = (req, event, orderId) => {
  try {
    const io = req.app && req.app.get('io');
    if (io) io.emit('salesBooking:update', { event, bookingId: String(orderId) });
  } catch (_) {}
};

// Performance & Monthly Trend grouped by salesman from Order collection
// Strictly counts salesman's own collected amount (advance + vendor settlements marked collectedFromVendor)
const performanceBySalesman = async (match = {}) => {
  const baseMatch = {
    createdBySalesman: { $ne: null },
    ...match,
  };

  const isCompletedExpr = { $in: [{ $toLower: { $ifNull: ['$orderStatus', ''] } }, ['delivered', 'completed']] };
  const isCancelledExpr = { $eq: [{ $toLower: { $ifNull: ['$orderStatus', ''] } }, 'cancelled'] };
  const isPaidExpr = {
    $or: [
      { $in: [{ $toLower: { $ifNull: ['$paymentStatus', ''] } }, ['completed', 'paid']] },
      { $eq: ['$fullPaymentCollected', true] },
      { $eq: ['$remainingAmount', 0] },
    ],
  };

  const totalExpr = { $ifNull: ['$finalTotal', { $ifNull: ['$totalAmount', 0] }] };

  const salesmanAdvExpr = {
    $cond: [
      { $ne: ['$salesmanAdvance', null] },
      { $min: [totalExpr, { $max: [0, '$salesmanAdvance'] }] },
      {
        $cond: [
          {
            $and: [
              isPaidExpr,
              { $ne: ['$collectedFromVendor', true] },
              { $gte: [{ $ifNull: ['$upfrontAmount', 0] }, totalExpr] },
            ],
          },
          0,
          { $min: [totalExpr, { $max: [0, { $ifNull: ['$upfrontAmount', 0] }] }] },
        ],
      },
    ],
  };

  const vendorDueExpr = { $max: [0, { $subtract: [totalExpr, salesmanAdvExpr] }] };
  const collectedFromVendorExpr = {
    $or: [
      { $eq: ['$collectedFromVendor', true] },
      { $lte: [vendorDueExpr, 0] },
    ],
  };

  const salesmanCollectedExpr = {
    $add: [salesmanAdvExpr, { $cond: [collectedFromVendorExpr, vendorDueExpr, 0] }],
  };

  const pendingFromVendorExpr = {
    $cond: [{ $and: [isPaidExpr, { $not: [collectedFromVendorExpr] }] }, vendorDueExpr, 0],
  };

  const pendingFromCustomerExpr = {
    $cond: [{ $not: [isPaidExpr] }, vendorDueExpr, 0],
  };

  const [rows, monthlyTrend] = await Promise.all([
    Order.aggregate([
      { $match: baseMatch },
      {
        $group: {
          _id: '$createdBySalesman',
          total: { $sum: 1 },
          completed: { $sum: { $cond: [isCompletedExpr, 1, 0] } },
          cancelled: { $sum: { $cond: [isCancelledExpr, 1, 0] } },
          confirmed: {
            $sum: {
              $cond: [{ $and: [{ $not: [isCompletedExpr] }, { $not: [isCancelledExpr] }] }, 1, 0],
            },
          },
          revenue: { $sum: { $cond: [{ $not: [isCancelledExpr] }, totalExpr, 0] } },
          collected: { $sum: { $cond: [{ $not: [isCancelledExpr] }, salesmanCollectedExpr, 0] } },
          salesmanCollected: { $sum: { $cond: [{ $not: [isCancelledExpr] }, salesmanCollectedExpr, 0] } },
          pendingFromVendor: { $sum: { $cond: [{ $not: [isCancelledExpr] }, pendingFromVendorExpr, 0] } },
          pendingFromCustomer: { $sum: { $cond: [{ $not: [isCancelledExpr] }, pendingFromCustomerExpr, 0] } },
        },
      },
      { $lookup: { from: Salesman.collection.name, localField: '_id', foreignField: '_id', as: 's' } },
      { $unwind: { path: '$s', preserveNullAndEmptyArrays: true } },
      {
        $project: {
          _id: 0,
          salesman: {
            _id: '$_id',
            name: { $ifNull: ['$s.name', 'Unknown'] },
            username: '$s.username',
            city: '$s.city',
            isActive: { $ifNull: ['$s.isActive', true] },
          },
          total: 1,
          confirmed: 1,
          completed: 1,
          cancelled: 1,
          revenue: 1,
          collected: 1,
          salesmanCollected: 1,
          pendingFromVendor: 1,
          pendingFromCustomer: 1,
          pending: { $max: [0, { $subtract: ['$revenue', '$collected'] }] },
          activeBookings: { $subtract: ['$total', '$cancelled'] },
        },
      },
      { $sort: { revenue: -1 } },
    ]),

    Order.aggregate([
      { $match: baseMatch },
      {
        $group: {
          _id: {
            $dateToString: { format: '%Y-%m', date: '$scheduledDelivery', timezone: 'Asia/Kolkata' },
          },
          total: { $sum: 1 },
          completed: { $sum: { $cond: [isCompletedExpr, 1, 0] } },
          cancelled: { $sum: { $cond: [isCancelledExpr, 1, 0] } },
          revenue: { $sum: { $cond: [{ $not: [isCancelledExpr] }, totalExpr, 0] } },
          collected: { $sum: { $cond: [{ $not: [isCancelledExpr] }, salesmanCollectedExpr, 0] } },
          pendingFromVendor: { $sum: { $cond: [{ $not: [isCancelledExpr] }, pendingFromVendorExpr, 0] } },
          pendingFromCustomer: { $sum: { $cond: [{ $not: [isCancelledExpr] }, pendingFromCustomerExpr, 0] } },
        },
      },
      { $sort: { _id: -1 } },
      { $limit: 12 },
    ]),
  ]);

  const enrichedRows = rows.map((r) => ({
    ...r,
    completionRate: r.activeBookings > 0 ? Math.round((r.completed / r.activeBookings) * 100) : 0,
    collectionRate: r.revenue > 0 ? Math.round((r.collected / r.revenue) * 100) : 0,
    avgOrderValue: r.activeBookings > 0 ? Math.round(r.revenue / r.activeBookings) : 0,
  }));

  const totals = enrichedRows.reduce(
    (a, r) => ({
      total: a.total + r.total,
      confirmed: a.confirmed + r.confirmed,
      completed: a.completed + r.completed,
      cancelled: a.cancelled + r.cancelled,
      activeBookings: a.activeBookings + r.activeBookings,
      revenue: a.revenue + r.revenue,
      collected: a.collected + r.collected,
      salesmanCollected: a.salesmanCollected + r.salesmanCollected,
      pendingFromVendor: a.pendingFromVendor + r.pendingFromVendor,
      pendingFromCustomer: a.pendingFromCustomer + r.pendingFromCustomer,
      pending: a.pending + r.pending,
    }),
    {
      total: 0,
      confirmed: 0,
      completed: 0,
      cancelled: 0,
      activeBookings: 0,
      revenue: 0,
      collected: 0,
      salesmanCollected: 0,
      pendingFromVendor: 0,
      pendingFromCustomer: 0,
      pending: 0,
    }
  );

  totals.completionRate =
    totals.activeBookings > 0 ? Math.round((totals.completed / totals.activeBookings) * 100) : 0;
  totals.collectionRate =
    totals.revenue > 0 ? Math.round((totals.collected / totals.revenue) * 100) : 0;
  totals.avgOrderValue =
    totals.activeBookings > 0 ? Math.round(totals.revenue / totals.activeBookings) : 0;

  return {
    rows: enrichedRows,
    totals,
    monthlyTrend: monthlyTrend.reverse().map((m) => ({
      month: m._id || 'Unscheduled',
      total: m.total,
      completed: m.completed,
      cancelled: m.cancelled,
      revenue: m.revenue,
      collected: m.collected,
      pendingFromVendor: m.pendingFromVendor,
      pendingFromCustomer: m.pendingFromCustomer,
      pending: Math.max(0, m.revenue - m.collected),
    })),
  };
};

module.exports = {
  POPULATE_SELLER,
  SELLER_ACTIVE_FILTER,
  STATUS_TO_ORDER,
  toISTDateStr,
  dayRange,
  rangeFilter,
  busySellerIds,
  attachAssignments,
  getCityDateAvailability,
  toTemplate,
  ping,
  performanceBySalesman,
  isValidId: (id) => mongoose.isValidObjectId(id),
};