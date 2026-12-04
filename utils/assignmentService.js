const mongoose = require('mongoose');
const OrderAssignment = require('../models/OrderAssignment');
const Seller = require('../models/Seller');
const Order = require('../models/Order');

const { ACTIVE_STATUSES } = OrderAssignment;
const HOUR = 3600000;
const DEFAULT_HOURS = Number(process.env.ASSIGNMENT_DEFAULT_HOURS) || 3;
const BUFFER_MS = (Number(process.env.ASSIGNMENT_BUFFER_MINUTES) || 0) * 60000;
const COMMISSION_RATE = Number(process.env.PLATFORM_COMMISSION_RATE) || 30; // 30% platform, 70% vendor
const ID_RE = /^[a-f\d]{24}$/i;

const isId = (v) => ID_RE.test(String(v || ''));
const toObjectId = (v) => new mongoose.Types.ObjectId(String(v));

class AssignmentError extends Error {
  constructor(status, message, code, extra) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const fmtIST = (d) =>
  new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });

// Any active job whose window touches [start, end] (plus buffer)
const overlap = (start, end) => ({
  active: true,
  startAt: { $lt: new Date(end.getTime() + BUFFER_MS) },
  endAt: { $gt: new Date(start.getTime() - BUFFER_MS) },
});

const resolveWindow = ({ order, startAt, endAt, durationHours }) => {
  const start = startAt ? new Date(startAt) : order.scheduledDelivery ? new Date(order.scheduledDelivery) : null;
  if (!start || isNaN(start.getTime())) {
    throw new AssignmentError(400, 'Start date and time is required (this order has no scheduled delivery).');
  }
  let end;
  if (endAt) {
    end = new Date(endAt);
  } else {
    const hours = Math.min(Math.max(Number(durationHours) || DEFAULT_HOURS, 0.5), 48);
    end = new Date(start.getTime() + hours * HOUR);
  }
  if (isNaN(end.getTime()) || end <= start) {
    throw new AssignmentError(400, 'End time must be after the start time.');
  }
  return { start, end };
};

const assertSellerFree = async (sellerId, start, end, excludeId) => {
  const filter = { seller: sellerId, ...overlap(start, end) };
  if (excludeId) filter._id = { $ne: excludeId };
  const clash = await OrderAssignment.findOne(filter).populate('order', 'customOrderId').lean();
  if (clash) {
    throw new AssignmentError(
      409,
      `Vendor is busy from ${fmtIST(clash.startAt)} to ${fmtIST(clash.endAt)}` +
        (clash.order?.customOrderId ? ` (order #${clash.order.customOrderId})` : '') +
        '.',
      'VENDOR_BUSY',
      { conflict: { startAt: clash.startAt, endAt: clash.endAt, assignmentId: clash._id } }
    );
  }
};

// ---------- Commission & Payment Split Helper ----------
function computePaymentSplit(orderDoc, paymentInput = {}) {
  const upfront = Number(orderDoc?.upfrontAmount || 0);
  const remaining = Number(orderDoc?.remainingAmount || 0);
  const total = Number(orderDoc?.finalTotal || orderDoc?.totalAmount || upfront + remaining);

  const platformCommission = Math.round((total * COMMISSION_RATE) / 100);
  const vendorEarning = Math.max(0, total - platformCommission);

  const hasCashDue = remaining > 0;
  const collectedAmount = hasCashDue
    ? Math.max(0, Number(paymentInput.collectedAmount ?? remaining))
    : 0;

  const allowedModes = ['none', 'cash', 'upi_to_vendor', 'online_paid', 'unpaid_dispute'];
  const requestedMode = String(paymentInput.collectionMode || '');
  const collectionMode = hasCashDue
    ? allowedModes.includes(requestedMode) && requestedMode !== 'none'
      ? requestedMode
      : 'cash'
    : 'online_paid';

  // Positive => Decoryy owes Vendor | Negative => Vendor owes Decoryy 30% cut | 0 => Settled
  const netBalance = vendorEarning - collectedAmount;

  return {
    totalOrderAmount: total,
    upfrontPaidOnline: upfront,
    cashDueFromCustomer: remaining,
    paymentConfirmed: Boolean(paymentInput.paymentConfirmed || !hasCashDue),
    collectedAmount,
    collectionMode,
    confirmedAt: new Date(),
    paymentNote: String(paymentInput.paymentNote || '').trim().slice(0, 500),
    commissionRate: COMMISSION_RATE,
    platformCommission,
    vendorEarning,
    netBalance,
    settlementStatus: netBalance === 0 ? 'settled' : 'pending',
    ...(netBalance === 0 ? { settledAt: new Date(), settledNote: 'Auto-settled on completion' } : {}),
  };
}

// ---------- Assign / reassign ----------
async function assignOrder({ orderId, sellerId, startAt, endAt, durationHours, notes, adminId, reassign }) {
  if (!isId(orderId)) throw new AssignmentError(400, 'Invalid order id.');
  if (!isId(sellerId)) throw new AssignmentError(400, 'Invalid vendor id.');

  const [order, seller] = await Promise.all([
    Order.findById(orderId)
      .select('customOrderId orderStatus scheduledDelivery totalAmount finalTotal upfrontAmount remainingAmount')
      .lean(),
    Seller.findById(sellerId).select('name approved blocked').lean(),
  ]);
  if (!order) throw new AssignmentError(404, 'Order not found.');
  if (!seller) throw new AssignmentError(404, 'Vendor not found.');
  if (String(order.orderStatus).toLowerCase() === 'cancelled') {
    throw new AssignmentError(400, 'A cancelled order cannot be assigned.');
  }
  if (seller.blocked) throw new AssignmentError(400, 'This vendor is blocked.');
  if (seller.approved === false) throw new AssignmentError(400, 'This vendor is not approved yet.');

  const { start, end } = resolveWindow({ order, startAt, endAt, durationHours });

  const existing = await OrderAssignment.findOne({ order: order._id, active: true });
  if (existing && !reassign) {
    throw new AssignmentError(409, 'This order is already assigned. Use reassign to move it.', 'ORDER_ALREADY_ASSIGNED');
  }

  await assertSellerFree(seller._id, start, end, existing && existing._id);

  // Reassign: free the old vendor first (restored if the new booking fails)
  let released = null;
  if (existing) {
    released = await OrderAssignment.findOneAndUpdate(
      { _id: existing._id, active: true },
      {
        $set: { active: false, status: 'released', releasedAt: new Date() },
        $push: { history: { status: 'released', by: 'admin', note: 'Reassigned to another vendor/time' } },
      },
      { new: false }
    );
    if (!released) throw new AssignmentError(409, 'Assignment just changed. Please refresh and try again.');
  }
  const restore = async () => {
    if (!released) return;
    await OrderAssignment.updateOne(
      { _id: released._id },
      {
        $set: { active: true, status: released.status },
        $unset: { releasedAt: 1 },
        $push: { history: { status: released.status, by: 'system', note: 'Reassign failed, restored' } },
      }
    ).catch((e) => console.error('[Assign] restore failed:', e.message));
  };

  // Pre-calculate expected split so vendor sees accurate numbers immediately
  const initialSplit = computePaymentSplit(order, { paymentConfirmed: false, collectedAmount: 0 });
  initialSplit.paymentConfirmed = false;
  initialSplit.confirmedAt = undefined;
  initialSplit.settlementStatus = 'pending';
  initialSplit.settledAt = undefined;
  initialSplit.settledNote = '';

  let doc;
  try {
    doc = await OrderAssignment.create({
      order: order._id,
      seller: seller._id,
      startAt: start,
      endAt: end,
      status: 'assigned',
      active: true,
      notes: String(notes || '').slice(0, 1000),
      assignedBy: isId(adminId) ? adminId : undefined,
      payment: initialSplit,
      history: [{ status: 'assigned', by: 'admin', note: existing ? 'Reassigned' : '' }],
    });
  } catch (err) {
    await restore();
    if (err && err.code === 11000) {
      throw new AssignmentError(409, 'This order was just assigned by someone else.', 'ORDER_ALREADY_ASSIGNED');
    }
    throw err;
  }

  // Race guard (no transactions needed): if any OTHER active job overlaps now, back off.
  const clash = await OrderAssignment.findOne({
    seller: seller._id,
    _id: { $ne: doc._id },
    ...overlap(start, end),
  })
    .select('_id')
    .lean();
  if (clash) {
    await OrderAssignment.deleteOne({ _id: doc._id });
    await restore();
    throw new AssignmentError(
      409,
      `${seller.name} was just booked for an overlapping time. Please pick another vendor.`,
      'VENDOR_BUSY'
    );
  }

  // Sync Order: link assignedVendor, pre-record expected commission, and keep status 'confirmed' (if currently 'processing')
  const curStatus = String(order.orderStatus || '').toLowerCase();
  await Order.updateOne(
    { _id: order._id },
    {
      $set: {
        assignedVendor: seller._id,
        commission: initialSplit.platformCommission,
        ...(curStatus === 'processing' ? { orderStatus: 'confirmed' } : {}),
      },
      $push: {
        history: {
          action: existing ? 'reassigned' : 'assigned',
          by: 'admin',
          byName: 'Admin',
          at: new Date(),
          note: `Assigned to ${seller.name}`,
        },
      },
    }
  ).catch((e) => console.error('[Assign] Order sync on assign failed:', e.message));

  return doc;
}

// ---------- Vendor status changes ----------
const VENDOR_TRANSITIONS = {
  accepted: ['assigned'],
  in_progress: ['accepted'],
  completed: ['in_progress'],
  declined: ['assigned', 'accepted'],
  cancelled: ['accepted', 'in_progress'],
};

async function vendorUpdateStatus({ assignmentId, sellerId, status, note = '', cancelReason = '', payment = {} }) {
  const from = VENDOR_TRANSITIONS[status];
  if (!from) throw new AssignmentError(400, 'Invalid status.', 'INVALID_STATUS');
  if (!isId(assignmentId)) throw new AssignmentError(400, 'Invalid assignment id.', 'INVALID_ID');

  const assignment = await OrderAssignment.findOne({
    _id: assignmentId,
    seller: sellerId,
    active: true,
  }).populate('order', 'customOrderId totalAmount finalTotal upfrontAmount remainingAmount paymentStatus orderStatus');

  if (!assignment) {
    throw new AssignmentError(404, 'Active order assignment not found.', 'NOT_FOUND');
  }
  if (!from.includes(assignment.status)) {
    throw new AssignmentError(409, 'This job cannot be moved to that status right now.', 'INVALID_TRANSITION');
  }

  const cleanReason = String(cancelReason || note || '').trim().slice(0, 500);

  // Require reason when declining/cancelling an already accepted or started job
  if ((status === 'declined' || status === 'cancelled') && assignment.status !== 'assigned' && !cleanReason) {
    throw new AssignmentError(400, 'Please select or enter a reason to cancel this job.', 'REASON_REQUIRED');
  }

  const now = new Date();
  const set = {
    status,
    active: ACTIVE_STATUSES.includes(status),
  };

  if (status === 'declined' || status === 'cancelled') {
    set.releasedAt = now;
    if (cleanReason) set.cancelReason = cleanReason;
  }

  if (status === 'completed') {
    const remaining = Number(assignment.order?.remainingAmount || 0);
    if (remaining > 0 && !payment?.paymentConfirmed) {
      throw new AssignmentError(
        400,
        `Please confirm collection of ₹${remaining} before marking this order completed.`,
        'PAYMENT_CONFIRMATION_REQUIRED'
      );
    }

    const split = computePaymentSplit(assignment.order, payment);
    set.completedAt = now;
    set.payment = split;
  }

  const updated = await OrderAssignment.findOneAndUpdate(
    { _id: assignmentId, seller: sellerId, active: true, status: { $in: from } },
    {
      $set: set,
      $push: {
        history: {
          status,
          at: now,
          by: 'vendor',
          note: cleanReason,
        },
      },
    },
    { new: true }
  );

  if (!updated) {
    throw new AssignmentError(409, 'This job just changed status. Please refresh and try again.', 'CONFLICT');
  }

  // Sync main Order document 1-to-1 with OrderAssignment:
  // - accepted / in_progress => keep Order as 'confirmed' (never change to 'in_progress')
  // - completed => mark Order 'delivered', completedAt, commission, paymentStatus 'completed', upfrontAmount = total, remainingAmount = 0
  // - declined / cancelled => clear assignedVendor & revert 'confirmed' back to 'processing'
  if (assignment.order?._id) {
    if (status === 'accepted' || status === 'in_progress') {
      const cur = String(assignment.order.orderStatus || '').toLowerCase();
      await Order.updateOne(
        { _id: assignment.order._id },
        {
          $set: {
            ...(cur === 'processing' ? { orderStatus: 'confirmed' } : {}),
          },
          $push: {
            history: {
              action: status === 'accepted' ? 'vendor_accepted' : 'work_started',
              by: 'vendor',
              byName: 'Vendor',
              at: now,
            },
          },
        }
      ).catch((e) => console.error('[Assign] Order sync on progress failed:', e.message));
    } else if (status === 'completed') {
      const remaining = Number(assignment.order.remainingAmount || 0);
      const total = Number(assignment.order.finalTotal || assignment.order.totalAmount || 0);
      const platformCommission =
        updated.payment?.platformCommission ?? Math.round((total * COMMISSION_RATE) / 100);

      await Order.findByIdAndUpdate(assignment.order._id, {
        $set: {
          orderStatus: 'delivered',
          completedAt: now,
          commission: platformCommission,
          ...(remaining > 0 && updated.payment?.paymentConfirmed
            ? {
                paymentStatus: 'completed',
                upfrontAmount: total,
                remainingAmount: 0,
              }
            : {}),
        },
        $push: {
          history: {
            action: 'delivered',
            by: 'vendor',
            byName: 'Vendor',
            at: now,
            note:
              updated.payment?.paymentNote ||
              `Completed & payment confirmed (${updated.payment?.collectionMode || 'paid'})`,
          },
        },
      }).catch((e) => console.error('[Assign] Order sync on completion failed:', e.message));
    } else if (status === 'declined' || status === 'cancelled') {
      const cur = String(assignment.order.orderStatus || '').toLowerCase();
      await Order.updateOne(
        { _id: assignment.order._id },
        {
          $set: {
            assignedVendor: null,
            ...(cur === 'confirmed' ? { orderStatus: 'processing' } : {}),
          },
          $push: {
            history: {
              action: status,
              by: 'vendor',
              byName: 'Vendor',
              at: now,
              note: cleanReason,
            },
          },
        }
      ).catch((e) => console.error('[Assign] Order sync on cancel/decline failed:', e.message));
    }
  }

  return updated;
}

// ---------- Freeing vendors ----------
async function releaseAssignment(assignmentId, { by = 'admin', note = '', status = 'released' } = {}) {
  if (!isId(assignmentId)) throw new AssignmentError(400, 'Invalid assignment id.');
  const now = new Date();
  const updated = await OrderAssignment.findOneAndUpdate(
    { _id: assignmentId, active: true },
    {
      $set: { active: false, status, releasedAt: now },
      $push: { history: { status, at: now, by, note: String(note).slice(0, 300) } },
    },
    { new: true }
  );
  if (!updated) throw new AssignmentError(409, 'This assignment is not active anymore.');

  // Sync Order: clear assignedVendor and revert 'confirmed' -> 'processing'
  if (updated.order) {
    await Order.updateOne(
      { _id: updated.order, orderStatus: { $in: ['confirmed', 'Confirmed'] } },
      {
        $set: { assignedVendor: null, orderStatus: 'processing' },
        $push: { history: { action: 'released', by, byName: 'Admin', at: now, note: String(note).slice(0, 300) } },
      }
    ).catch(() => {});
    await Order.updateOne(
      { _id: updated.order, assignedVendor: updated.seller },
      { $set: { assignedVendor: null } }
    ).catch(() => {});
  }

  return updated;
}

// Called when an order is cancelled/deleted. Never throws.
async function releaseByOrder(orderId, note = 'Order cancelled') {
  try {
    const r = await OrderAssignment.updateMany(
      { order: orderId, active: true },
      {
        $set: { active: false, status: 'cancelled', releasedAt: new Date() },
        $push: { history: { status: 'cancelled', by: 'system', note } },
      }
    );
    return r.modifiedCount || 0;
  } catch (err) {
    console.error('[Assign] releaseByOrder failed:', err.message);
    return 0;
  }
}

// Releases ALL active jobs of a vendor
async function freeSeller(sellerId, { note = 'Freed by admin' } = {}) {
  if (!isId(sellerId)) throw new AssignmentError(400, 'Invalid vendor id.');
  const now = new Date();
  const activeJobs = await OrderAssignment.find({ seller: sellerId, active: true }).select('order').lean();
  const orderIds = activeJobs.map((j) => j.order).filter(Boolean);

  const r = await OrderAssignment.updateMany(
    { seller: sellerId, active: true },
    {
      $set: { active: false, status: 'released', releasedAt: now },
      $push: { history: { status: 'released', at: now, by: 'admin', note: String(note).slice(0, 300) } },
    }
  );

  if (orderIds.length) {
    await Order.updateMany(
      { _id: { $in: orderIds }, orderStatus: { $in: ['confirmed', 'Confirmed'] } },
      {
        $set: { assignedVendor: null, orderStatus: 'processing' },
        $push: { history: { action: 'released', by: 'admin', byName: 'Admin', at: now, note: String(note).slice(0, 300) } },
      }
    ).catch(() => {});
    await Order.updateMany(
      { _id: { $in: orderIds }, assignedVendor: sellerId },
      { $set: { assignedVendor: null } }
    ).catch(() => {});
  }

  return r.modifiedCount || 0;
}

// ---------- Availability ----------
async function busyWindows(sellerId, from, to) {
  return OrderAssignment.find({ seller: sellerId, ...overlap(from, to) })
    .sort({ startAt: 1 })
    .populate('order', 'customOrderId customerName address.city')
    .lean();
}

async function availableSellers({ start, end, city, pincode, limit = 50 }) {
  const busyIds = await OrderAssignment.distinct('seller', overlap(start, end));
  const q = { approved: true, blocked: false, _id: { $nin: busyIds } };
  if (city) {
    const safe = String(city).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (safe) q.city = new RegExp(`^${safe}$`, 'i');
  }
  if (pincode) q.pincode = String(pincode).trim();
  return Seller.find(q)
    .select('name city pincode businessPhone rating isPremium')
    .sort({ isPremium: -1, rating: -1, name: 1 })
    .limit(Math.min(Number(limit) || 50, 200))
    .lean();
}

module.exports = {
  AssignmentError,
  ACTIVE_STATUSES,
  COMMISSION_RATE,
  isId,
  toObjectId,
  overlap,
  computePaymentSplit,
  assignOrder,
  vendorUpdateStatus,
  releaseAssignment,
  releaseByOrder,
  freeSeller,
  busyWindows,
  availableSellers,
};