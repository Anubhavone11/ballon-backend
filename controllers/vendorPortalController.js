const OrderAssignment = require('../models/OrderAssignment');
const Seller = require('../models/Seller');
const { ACTIVE_STATUSES, isId, toObjectId, vendorUpdateStatus, AssignmentError } = require('../utils/assignmentService');
const { enrichAssignmentsWithImages } = require('../utils/enrichOrderImages');

// Everything a vendor needs to do the job (still no customer email or transaction id).
// - items / addOns: name, price, quantity and image of every package
// - address: full address including landmark and map coordinates
// - pricing fields: so the vendor sees the exact total and the 70% / 30% split
// Fields that do not exist on your Order schema are simply ignored by Mongoose.
const ORDER_FIELDS = [
  'customOrderId', 'customerName', 'phone', 'whatsappPhone', 'address',
  'occasion', 'timeSlot', 'decorationDetails', 'balloonColours', 'otherChanges', 'referenceImage', 'source',
  'items', 'addOns',
  'scheduledDelivery', 'createdAt',
  'paymentMethod', 'paymentStatus',
  'totalAmount', 'upfrontAmount', 'remainingAmount',
  'shippingCost', 'codExtraCharge', 'finalTotal', 'couponCode',
  'notes', 'specialInstructions', 'instructions', 'deliveryInstructions',
  'orderStatus',
].join(' ');

const HISTORY_STATUSES = ['completed', 'declined', 'released', 'cancelled'];
const IST_MS = 5.5 * 3600000;

const handle = (res, err, label) => {
  if (err instanceof AssignmentError) {
    return res.status(err.status).json({ success: false, message: err.message, code: err.code });
  }
  console.error(`${label}:`, err);
  return res.status(500).json({ success: false, message: 'Server error.' });
};

const parseDate = (v) => {
  if (!v) return null;
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d;
};

// Image enrichment must never break the response
const withImages = async (list) => {
  try {
    await enrichAssignmentsWithImages(list);
  } catch (err) {
    console.error('enrich images failed:', err.message);
  }
};

exports.dashboard = async (req, res) => {
  try {
    const sellerId = toObjectId(req.vendor.sellerId);
    const now = new Date();
    const dayStart = new Date(Math.floor((now.getTime() + IST_MS) / 86400000) * 86400000 - IST_MS);
    const dayEnd = new Date(dayStart.getTime() + 86400000);
    const pop = { path: 'order', select: ORDER_FIELDS };

    const [current, next, grouped, today, overdue, seller, earningsAgg] = await Promise.all([
      OrderAssignment.findOne({ seller: sellerId, active: true, startAt: { $lte: now }, endAt: { $gt: now } })
        .populate(pop).lean(),
      OrderAssignment.findOne({ seller: sellerId, active: true, startAt: { $gt: now } })
        .sort({ startAt: 1 }).populate(pop).lean(),
      OrderAssignment.aggregate([{ $match: { seller: sellerId } }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
      OrderAssignment.find({ seller: sellerId, active: true, startAt: { $gte: dayStart, $lt: dayEnd } })
        .sort({ startAt: 1 }).populate(pop).lean(),
      OrderAssignment.countDocuments({ seller: sellerId, active: true, endAt: { $lte: now } }),
      Seller.findById(sellerId).select('name city rating').lean(),

      // Earnings from completed jobs (saved by vendorUpdateStatus -> computePaymentSplit)
      OrderAssignment.aggregate([
        { $match: { seller: sellerId, status: 'completed' } },
        {
          $group: {
            _id: null,
            vendorEarned: { $sum: '$payment.vendorEarning' },
            pendingPayoutToVendor: {
              $sum: {
                $cond: [
                  { $and: [{ $eq: ['$payment.settlementStatus', 'pending'] }, { $gt: ['$payment.netBalance', 0] }] },
                  '$payment.netBalance',
                  0,
                ],
              },
            },
            pendingCommissionToAdmin: {
              $sum: {
                $cond: [
                  { $and: [{ $eq: ['$payment.settlementStatus', 'pending'] }, { $lt: ['$payment.netBalance', 0] }] },
                  { $abs: '$payment.netBalance' },
                  0,
                ],
              },
            },
          },
        },
      ]),
    ]);

    await withImages([current, next, ...today].filter(Boolean));

    const counts = {};
    grouped.forEach((g) => (counts[g._id] = g.count));
    const activeCount = ACTIVE_STATUSES.reduce((n, s) => n + (counts[s] || 0), 0);
    const e = earningsAgg[0] || {};

    return res.json({
      success: true,
      vendor: seller,
      availability: { isBusy: !!current, busyUntil: current ? current.endAt : null },
      current,
      next,
      today,
      stats: {
        active: activeCount,
        pendingResponse: counts.assigned || 0,
        completed: counts.completed || 0,
        overdue,
      },
      earnings: {
        vendorEarned: e.vendorEarned || 0,
        pendingPayoutToVendor: e.pendingPayoutToVendor || 0,
        pendingCommissionToAdmin: e.pendingCommissionToAdmin || 0,
      },
    });
  } catch (err) {
    return handle(res, err, 'vendor dashboard error');
  }
};

exports.listOrders = async (req, res) => {
  try {
    const { status = 'active', from, to } = req.query;
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);

    const q = { seller: toObjectId(req.vendor.sellerId) };
    if (status === 'active') q.status = { $in: ACTIVE_STATUSES };
    else if (status === 'history') q.status = { $in: HISTORY_STATUSES };
    else if (status !== 'all' && OrderAssignment.ALL_STATUSES.includes(status)) q.status = status;

    const f = parseDate(from);
    const t = parseDate(to);
    if (f || t) {
      q.startAt = {};
      if (f) q.startAt.$gte = f;
      if (t) q.startAt.$lte = t;
    }

    const sort = status === 'history' ? { startAt: -1 } : { startAt: 1 };
    const [items, total] = await Promise.all([
      OrderAssignment.find(q).sort(sort).skip((page - 1) * limit).limit(limit)
        .populate({ path: 'order', select: ORDER_FIELDS }).lean(),
      OrderAssignment.countDocuments(q),
    ]);

    await withImages(items);

    return res.json({
      success: true,
      assignments: items,
      pagination: { total, page, limit, totalPages: Math.max(Math.ceil(total / limit), 1) },
    });
  } catch (err) {
    return handle(res, err, 'vendor listOrders error');
  }
};

exports.getOrder = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid id.' });
    const a = await OrderAssignment.findOne({ _id: req.params.id, seller: req.vendor.sellerId })
      .populate({ path: 'order', select: ORDER_FIELDS }).lean();
    if (!a) return res.status(404).json({ success: false, message: 'Order not found.' });
    await withImages([a]);
    return res.json({ success: true, assignment: a });
  } catch (err) {
    return handle(res, err, 'vendor getOrder error');
  }
};

// Forwards cancelReason and payment to the service.
// Without these, completing an order failed with PAYMENT_CONFIRMATION_REQUIRED (400).
exports.updateStatus = async (req, res) => {
  try {
    const updated = await vendorUpdateStatus({
      assignmentId: req.params.id,
      sellerId: req.vendor.sellerId,
      status: String(req.body?.status || ''),
      note: req.body?.note,
      cancelReason: req.body?.cancelReason,
      payment: req.body?.payment,
    });
    return res.json({ success: true, message: 'Status updated.', assignment: updated });
  } catch (err) {
    return handle(res, err, 'vendor updateStatus error');
  }
};

// Busy windows between from and to (defaults to next 30 days)
exports.schedule = async (req, res) => {
  try {
    const from = parseDate(req.query.from) || new Date();
    const to = parseDate(req.query.to) || new Date(from.getTime() + 30 * 86400000);
    const items = await OrderAssignment.find({
      seller: toObjectId(req.vendor.sellerId),
      active: true,
      startAt: { $lt: to },
      endAt: { $gt: from },
    }).sort({ startAt: 1 }).populate('order', 'customOrderId address.city').lean();
    return res.json({ success: true, busy: items });
  } catch (err) {
    return handle(res, err, 'vendor schedule error');
  }
};