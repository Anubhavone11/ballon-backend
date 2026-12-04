const bcrypt = require('bcryptjs');
const VendorAccount = require('../models/VendorAccount');
const OrderAssignment = require('../models/OrderAssignment');
const Order = require('../models/Order');
const Seller = require('../models/Seller');
const svc = require('../utils/assignmentService');

const { AssignmentError, ACTIVE_STATUSES, isId } = svc;
const HISTORY_STATUSES = ['completed', 'declined', 'released', 'cancelled'];

const handle = (res, err, label) => {
  if (err instanceof AssignmentError) {
    return res.status(err.status).json({ success: false, message: err.message, code: err.code, ...(err.extra || {}) });
  }
  if (err && err.code === 11000) {
    return res.status(409).json({ success: false, message: 'That value is already in use.' });
  }
  console.error(`${label}:`, err);
  return res.status(500).json({ success: false, message: 'Server error.' });
};

const parseDate = (v) => {
  if (!v) return null;
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d;
};
const USERNAME_RE = /^[a-z0-9._-]{3,40}$/;

const accountView = (a) => ({
  id: a._id,
  seller: a.seller,
  username: a.username,
  isActive: a.isActive,
  lastLoginAt: a.lastLoginAt,
  createdAt: a.createdAt,
});

// ================= Vendor login accounts =================
exports.listAccounts = async (req, res) => {
  try {
    const accounts = await VendorAccount.find()
      .sort({ createdAt: -1 })
      .populate('seller', 'name city businessPhone approved blocked')
      .select('-password')
      .lean();
    return res.json({ success: true, accounts });
  } catch (err) {
    return handle(res, err, 'listAccounts');
  }
};

exports.createAccount = async (req, res) => {
  try {
    const { sellerId } = req.body || {};
    const username = String(req.body?.username || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!isId(sellerId)) return res.status(400).json({ success: false, message: 'Choose a vendor.' });
    if (!USERNAME_RE.test(username)) {
      return res.status(400).json({ success: false, message: 'Username: 3-40 chars, letters, numbers, . _ - only.' });
    }
    if (password.length < 8) {
      return res.status(400).json({ success: false, message: 'Password must be at least 8 characters.' });
    }
    const seller = await Seller.findById(sellerId).select('name').lean();
    if (!seller) return res.status(404).json({ success: false, message: 'Vendor not found.' });

    if (await VendorAccount.exists({ seller: sellerId })) {
      return res.status(409).json({ success: false, message: 'This vendor already has a login.' });
    }
    if (await VendorAccount.exists({ username })) {
      return res.status(409).json({ success: false, message: 'That username is taken.' });
    }
    const account = await VendorAccount.create({
      seller: sellerId,
      username,
      password: await bcrypt.hash(password, 10),
      createdBy: isId(req.user?.id) ? req.user.id : undefined,
    });
    return res.status(201).json({ success: true, message: 'Vendor login created.', account: accountView(account) });
  } catch (err) {
    return handle(res, err, 'createAccount');
  }
};

// PATCH /accounts/:sellerId   { username?, password?, isActive? }
exports.updateAccount = async (req, res) => {
  try {
    if (!isId(req.params.sellerId)) return res.status(400).json({ success: false, message: 'Invalid vendor id.' });
    const account = await VendorAccount.findOne({ seller: req.params.sellerId });
    if (!account) return res.status(404).json({ success: false, message: 'Login not found.' });

    const { username, password, isActive } = req.body || {};
    let revoke = false;

    if (username !== undefined) {
      const u = String(username).trim().toLowerCase();
      if (!USERNAME_RE.test(u)) return res.status(400).json({ success: false, message: 'Invalid username.' });
      if (u !== account.username) {
        if (await VendorAccount.exists({ username: u, _id: { $ne: account._id } })) {
          return res.status(409).json({ success: false, message: 'That username is taken.' });
        }
        account.username = u;
      }
    }
    if (password !== undefined && String(password) !== '') {
      if (String(password).length < 8) {
        return res.status(400).json({ success: false, message: 'Password must be at least 8 characters.' });
      }
      account.password = await bcrypt.hash(String(password), 10);
      revoke = true;
    }
    if (isActive !== undefined) {
      const next = isActive === true || isActive === 'true';
      if (next !== account.isActive) revoke = revoke || !next;
      account.isActive = next;
    }
    if (revoke) account.tokenVersion += 1;
    await account.save();
    return res.json({ success: true, message: 'Login updated.', account: accountView(account) });
  } catch (err) {
    return handle(res, err, 'updateAccount');
  }
};

exports.deleteAccount = async (req, res) => {
  try {
    if (!isId(req.params.sellerId)) return res.status(400).json({ success: false, message: 'Invalid vendor id.' });
    const r = await VendorAccount.deleteOne({ seller: req.params.sellerId });
    if (!r.deletedCount) return res.status(404).json({ success: false, message: 'Login not found.' });
    return res.json({ success: true, message: 'Login removed.' });
  } catch (err) {
    return handle(res, err, 'deleteAccount');
  }
};

// ================= Assignments =================
exports.listAssignments = async (req, res) => {
  try {
    const { status = 'active', sellerId, orderId, from, to } = req.query;
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 25, 1), 200);

    const q = {};
    if (status === 'active') q.status = { $in: ACTIVE_STATUSES };
    else if (status === 'history') q.status = { $in: HISTORY_STATUSES };
    else if (status !== 'all' && OrderAssignment.ALL_STATUSES.includes(status)) q.status = status;
    if (sellerId) {
      if (!isId(sellerId)) return res.status(400).json({ success: false, message: 'Invalid vendor id.' });
      q.seller = sellerId;
    }
    if (orderId) {
      if (!isId(orderId)) return res.status(400).json({ success: false, message: 'Invalid order id.' });
      q.order = orderId;
    }
    const f = parseDate(from);
    const t = parseDate(to);
    if (f || t) {
      q.startAt = {};
      if (f) q.startAt.$gte = f;
      if (t) q.startAt.$lte = t;
    }

    const [items, total] = await Promise.all([
      OrderAssignment.find(q)
        .sort({ startAt: status === 'history' ? -1 : 1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate('order', 'customOrderId customerName phone address.city scheduledDelivery orderStatus')
        .populate('seller', 'name city businessPhone')
        .lean(),
      OrderAssignment.countDocuments(q),
    ]);
    return res.json({
      success: true,
      assignments: items,
      pagination: { total, page, limit, totalPages: Math.max(Math.ceil(total / limit), 1) },
    });
  } catch (err) {
    return handle(res, err, 'listAssignments');
  }
};

exports.assign = async (req, res) => {
  try {
    const { orderId, sellerId, startAt, endAt, durationHours, notes, reassign } = req.body || {};
    const doc = await svc.assignOrder({
      orderId,
      sellerId,
      startAt,
      endAt,
      durationHours,
      notes,
      adminId: req.user?.id,
      reassign: reassign === true || reassign === 'true',
    });

    await Order.findByIdAndUpdate(orderId, {
      $set: { assignedVendor: sellerId },
      $push: { history: { action: 'assigned', by: 'admin', byName: 'Admin', note: 'Assigned via Order Assignments' } },
    }).catch(() => {});

    return res.status(201).json({ success: true, message: 'Order assigned.', assignment: doc });
  } catch (err) {
    return handle(res, err, 'assign');
  }
};

exports.release = async (req, res) => {
  try {
    const doc = await svc.releaseAssignment(req.params.id, { by: 'admin', note: req.body?.reason || 'Released by admin' });

    if (doc?.order) {
      await Order.findByIdAndUpdate(doc.order, {
        $set: { assignedVendor: null },
        $push: { history: { action: 'released', by: 'admin', byName: 'Admin', note: req.body?.reason || 'Released by admin' } },
      }).catch(() => {});
    }

    return res.json({ success: true, message: 'Assignment released. Vendor is free for that time.', assignment: doc });
  } catch (err) {
    return handle(res, err, 'release');
  }
};

exports.getOrderAssignment = async (req, res) => {
  try {
    if (!isId(req.params.orderId)) return res.status(400).json({ success: false, message: 'Invalid order id.' });
    const a = await OrderAssignment.findOne({ order: req.params.orderId, active: true })
      .populate('seller', 'name city businessPhone')
      .lean();
    return res.json({ success: true, assignment: a || null });
  } catch (err) {
    return handle(res, err, 'getOrderAssignment');
  }
};

// ================= Vendor availability =================
exports.freeSeller = async (req, res) => {
  try {
    const n = await svc.freeSeller(req.params.sellerId, { note: req.body?.reason || 'Freed by admin' });

    await Order.updateMany(
      { assignedVendor: req.params.sellerId, orderStatus: { $nin: ['delivered', 'cancelled'] } },
      { $set: { assignedVendor: null } }
    ).catch(() => {});

    return res.json({
      success: true,
      message: n ? `Vendor freed (${n} job${n > 1 ? 's' : ''} released).` : 'Vendor had no active jobs.',
      released: n,
    });
  } catch (err) {
    return handle(res, err, 'freeSeller');
  }
};

exports.availability = async (req, res) => {
  try {
    if (!isId(req.params.sellerId)) return res.status(400).json({ success: false, message: 'Invalid vendor id.' });
    const from = parseDate(req.query.from) || new Date();
    const to = parseDate(req.query.to) || new Date(from.getTime() + 30 * 86400000);
    const busy = await svc.busyWindows(req.params.sellerId, from, to);
    return res.json({ success: true, busy });
  } catch (err) {
    return handle(res, err, 'availability');
  }
};

// GET /sellers/available?from=&to=&city=&pincode=
exports.availableSellers = async (req, res) => {
  try {
    const start = parseDate(req.query.from);
    const end = parseDate(req.query.to);
    if (!start || !end || end <= start) {
      return res.status(400).json({ success: false, message: 'Valid from and to times are required.' });
    }
    const sellers = await svc.availableSellers({
      start,
      end,
      city: req.query.city,
      pincode: req.query.pincode,
      limit: req.query.limit,
    });
    return res.json({ success: true, sellers });
  } catch (err) {
    return handle(res, err, 'availableSellers');
  }
};

// GET /sellers/busy-now  -> who is on a job right now
exports.busyNow = async (req, res) => {
  try {
    const now = new Date();
    const items = await OrderAssignment.find({ active: true, startAt: { $lte: now }, endAt: { $gt: now } })
      .populate('seller', 'name city')
      .populate('order', 'customOrderId')
      .lean();
    return res.json({ success: true, busy: items });
  } catch (err) {
    return handle(res, err, 'busyNow');
  }
};