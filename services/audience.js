const User = require('../models/User');
const Seller = require('../models/Seller');
const Order = require('../models/Order');
const UserGroup = require('../models/UserGroup');
const { customerIdForOrder } = require('../notifications/recipients');

const PAGE = 500;

const cfg = (target) =>
  target === 'seller'
    ? { Model: Seller, phone: 'businessPhone', base: { approved: true, blocked: { $ne: true } } }
    : { Model: User, phone: 'phone', base: { marketingOptOut: { $ne: true } } }; // add this boolean to User if you want opt-outs

async function baseFilter(aud) {
  const { base } = cfg(aud.target);
  if (aud.kind === 'users') return { ...base, _id: { $in: aud.ids } };
  if (aud.kind === 'group') {
    const g = await UserGroup.findById(aud.groupId).select('memberIds').lean();
    return { ...base, _id: { $in: g?.memberIds || [] } };
  }
  return base; // 'all'
}

async function countAudience(aud) {
  if (aud.kind === 'orders') return aud.ids.length;
  const { Model } = cfg(aud.target);
  return Model.countDocuments(await baseFilter(aud));
}

// Yields arrays of { recipientId, name, phone, ctx }. _id-paginated, so memory stays flat.
async function* iterateAudience(aud) {
  if (aud.kind === 'orders') {
    const u = cfg('user');
    for (let i = 0; i < aud.ids.length; i += PAGE) {
      const orders = await Order.find({ _id: { $in: aud.ids.slice(i, i + PAGE) } }).lean();
      const custIds = await Promise.all(orders.map((o) => customerIdForOrder(o)));
      const users = await User.find({ ...u.base, _id: { $in: custIds.filter(Boolean) } })
        .select('name phone').lean();
      const byId = new Map(users.map((x) => [String(x._id), x]));
      const out = [];
      orders.forEach((o, k) => {
        const x = byId.get(String(custIds[k]));
        if (x) out.push({ recipientId: x._id, name: x.name, phone: x.phone, ctx: { orderId: o._id } });
      });
      if (out.length) yield out;
    }
    return;
  }

  const { Model, phone } = cfg(aud.target);
  const filter = await baseFilter(aud);
  let last = null;
  for (;;) {
    const q = last ? { ...filter, _id: { ...(filter._id || {}), $gt: last } } : filter;
    const rows = await Model.find(q).select(`name ${phone}`).sort({ _id: 1 }).limit(PAGE).lean();
    if (!rows.length) break;
    last = rows[rows.length - 1]._id;
    yield rows.map((r) => ({ recipientId: r._id, name: r.name, phone: r[phone], ctx: {} }));
  }
}

module.exports = { iterateAudience, countAudience, cfg };