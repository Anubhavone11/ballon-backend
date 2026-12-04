const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const Salesman = require('../models/Salesman');
const Order = require('../models/Order');
const OrderAssignment = require('../models/OrderAssignment');
const Seller = require('../models/Seller');
const svc = require('../utils/assignmentService');
const { releaseCitySlot } = require('../utils/slotManager');
const { sendOrderStatusUpdateEmail } = require('./orderController');
const U = require('../utils/salesmanBooking');

const fail = (res, code, message) => res.status(code).json({ success: false, message });
const serverError = (res, err, label) => {
  console.error(`[adminSalesman] ${label}:`, err);
  return fail(res, 500, 'Server error.');
};

/* ---------- Salesmen ---------- */

exports.listSalesmen = async (req, res) => {
  try {
    const salesmen = await Salesman.find().sort({ createdAt: -1 });
    res.json({ success: true, salesmen });
  } catch (err) {
    serverError(res, err, 'listSalesmen');
  }
};

exports.createSalesman = async (req, res) => {
  try {
    const { name, username, password, phone, city } = req.body;
    if (!name || !username || !password) return fail(res, 400, 'Name, username and password are required.');
    if (String(password).length < 6) return fail(res, 400, 'Password must be at least 6 characters.');

    const uname = String(username).toLowerCase().trim();
    if (await Salesman.findOne({ username: uname })) return fail(res, 409, 'Username already taken.');

    const s = await Salesman.create({
      name,
      username: uname,
      phone,
      city,
      password: await bcrypt.hash(String(password), 10),
    });
    const salesman = s.toObject();
    delete salesman.password;
    res.status(201).json({ success: true, salesman });
  } catch (err) {
    serverError(res, err, 'createSalesman');
  }
};

exports.updateSalesman = async (req, res) => {
  try {
    const { id } = req.params;
    if (!U.isValidId(id)) return fail(res, 400, 'Invalid salesman id.');

    const update = {};
    ['name', 'phone', 'city', 'isActive'].forEach((k) => {
      if (req.body[k] !== undefined) update[k] = req.body[k];
    });
    if (req.body.username) {
      const username = String(req.body.username).toLowerCase().trim();
      if (await Salesman.findOne({ username, _id: { $ne: id } })) return fail(res, 409, 'Username already taken.');
      update.username = username;
    }
    const $update = {$set: update };
    if (req.body.password) {
      if (String(req.body.password).length < 6) return fail(res, 400, 'Password must be at least 6 characters.');
      update.password = await bcrypt.hash(String(req.body.password), 10);
      $update.$inc = { tokenVersion: 1 };
    }
    if (update.isActive === false) $update.$inc = { tokenVersion: 1 };

    const salesman = await Salesman.findByIdAndUpdate(id, $update, { new: true });
    if (!salesman) return fail(res, 404, 'Salesman not found.');
    res.json({ success: true, salesman });
  } catch (err) {
    serverError(res, err, 'updateSalesman');
  }
};

/* ---------- Bookings (Unified Order collection) ---------- */

exports.listBookings = async (req, res) => {
  try {
    const { status, city, salesman, salesmanId, date, from, to, q, search, unassigned } = req.query;
    const query = { createdBySalesman: { $ne: null } };

    if (U.STATUS_TO_ORDER[status]) {
      query.orderStatus = { $in: U.STATUS_TO_ORDER[status] };
    }
    if (city) query['address.city'] = new RegExp(`^${String(city).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');

    const sid = salesman || salesmanId;
    if (sid && U.isValidId(sid)) query.createdBySalesman = sid;

    if (date) {
      const dr = U.dayRange(date);
      if (dr) query.scheduledDelivery = dr;
    } else {
      const range = U.rangeFilter(from, to);
      if (range) query.scheduledDelivery = range;
    }

    const term = q || search;
    if (term) {
      const rx = new RegExp(String(term).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      query.$or = [
        { customerName: rx },
        { phone: rx },
        { 'address.city': rx },
        { customOrderId: rx },
      ];
    }

    const orders = await Order.find(query)
      .populate('createdBySalesman', 'name username phone')
      .populate('assignedVendor', U.POPULATE_SELLER)
      .sort({ scheduledDelivery: -1, createdAt: -1 })
      .limit(500);

    let enriched = await U.attachAssignments(orders);
    if (unassigned === 'true') {
      enriched = enriched.filter((o) => !o.assignedVendor);
    }

    res.json({ success: true, bookings: enriched.map(U.toTemplate) });
  } catch (err) {
    serverError(res, err, 'listBookings');
  }
};

exports.groundTeam = async (req, res) => {
  try {
    const date = req.query.date || U.toISTDateStr(new Date());
    const busyIds = new Set(await U.busySellerIds(date));
    const sellers = await Seller.find(U.SELLER_ACTIVE_FILTER).select(U.POPULATE_SELLER).lean();

    const team = sellers.map((s) => ({
      ...s,
      phone: s.businessPhone || s.phone || '',
      busy: busyIds.has(String(s._id)),
    }));

    res.json({
      success: true,
      date,
      team,
      busy: team.filter((t) => t.busy),
      free: team.filter((t) => !t.busy),
    });
  } catch (err) {
    serverError(res, err, 'groundTeam');
  }
};

exports.assign = async (req, res) => {
  try {
    const { id } = req.params;
    const { sellerId } = req.body;
    if (!U.isValidId(id) || !U.isValidId(sellerId)) {
      return fail(res, 400, 'Invalid booking or vendor ID.');
    }

    const order = await Order.findById(id);
    if (!order) return fail(res, 404, 'Booking not found.');

    const startAt = order.scheduledDelivery ? new Date(order.scheduledDelivery) : new Date();
    const endAt = new Date(startAt.getTime() + 3 * 3600000);

    await svc.assignOrder({
      orderId: order._id,
      sellerId,
      startAt,
      endAt,
      notes: [order.occasion, order.decorationDetails].filter(Boolean).join(' · '),
      adminId: req.user?.id,
      reassign: true,
    });

    order.assignedVendor = sellerId;
    order.history.push({ action: 'assigned', by: 'admin', byName: 'Admin' });
    await order.save();
    await order.populate('assignedVendor', U.POPULATE_SELLER);

    U.ping(req, 'assigned', order._id);
    res.json({ success: true, booking: U.toTemplate(order) });
  } catch (err) {
    if (err instanceof svc.AssignmentError) {
      return fail(res, err.status, err.message);
    }
    serverError(res, err, 'assign');
  }
};

exports.complete = async (req, res) => {
  try {
    if (!U.isValidId(req.params.id)) return fail(res, 400, 'Invalid booking id.');
    const order = await Order.findById(req.params.id);
    if (!order) return fail(res, 404, 'Booking not found.');
    if (order.orderStatus === 'cancelled' || order.orderStatus === 'delivered') {
      return fail(res, 400, `This booking is already ${order.orderStatus}.`);
    }

    order.orderStatus = 'delivered';
    order.completedAt = new Date();
    order.history.push({ action: 'completed', by: 'admin', byName: 'Admin' });
    await order.save();

    await OrderAssignment.updateMany(
      { order: order._id, active: true },
      {
        $set: { active: false, status: 'completed', completedAt: new Date() },$push: { history: { status: 'completed', by: 'admin' } },
      }
    ).catch(() => {});

    const [enriched] = await U.attachAssignments([order]);
    sendOrderStatusUpdateEmail(order).catch(() => {});
    U.ping(req, 'completed', order._id);
    res.json({ success: true, booking: U.toTemplate(enriched) });
  } catch (err) {
    serverError(res, err, 'complete');
  }
};

exports.cancel = async (req, res) => {
  try {
    if (!U.isValidId(req.params.id)) return fail(res, 400, 'Invalid booking id.');
    const order = await Order.findById(req.params.id);
    if (!order) return fail(res, 404, 'Booking not found.');
    if (order.orderStatus === 'cancelled' || order.orderStatus === 'delivered') {
      return fail(res, 400, `This booking is already ${order.orderStatus}.`);
    }

    order.orderStatus = 'cancelled';
    order.cancelledAt = new Date();
    order.cancelledBy = 'admin';
    order.cancelReason = String(req.body.reason || '').trim().slice(0, 500);
    order.history.push({ action: 'cancelled', by: 'admin', byName: 'Admin', note: order.cancelReason });

    if (order.slotReserved && order.address?.city && order.scheduledDelivery) {
      await releaseCitySlot(order.address.city, order.scheduledDelivery).catch(() => {});
      order.slotReserved = false;
    }

    await order.save();

    await OrderAssignment.updateMany(
      { order: order._id, active: true },
      {
        $set: { active: false, status: 'cancelled', cancelReason: order.cancelReason },$push: { history: { status: 'cancelled', by: 'admin', note: order.cancelReason } },
      }
    ).catch(() => {});

    const [enriched] = await U.attachAssignments([order]);
    sendOrderStatusUpdateEmail(order).catch(() => {});
    U.ping(req, 'cancelled', order._id);
    res.json({ success: true, booking: U.toTemplate(enriched) });
  } catch (err) {
    serverError(res, err, 'cancel');
  }
};

/* ---------- Performance ---------- */

exports.performance = async (req, res) => {
  try {
    const match = {};
    const range = U.rangeFilter(req.query.from, req.query.to);
    if (range) match.scheduledDelivery = range;
    if (req.query.city) {
      match['address.city'] = new RegExp(`^${String(req.query.city).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    }
    if (req.query.salesman && U.isValidId(req.query.salesman)) {
      match.createdBySalesman = new mongoose.Types.ObjectId(String(req.query.salesman));
    }

    const { rows, totals, monthlyTrend } = await U.performanceBySalesman(match);
    res.json({ success: true, performance: rows, totals, monthlyTrend });
  } catch (err) {
    serverError(res, err, 'performance');
  }
};