const mongoose = require('mongoose');
const Campaign = require('../models/Campaign');
const CampaignRecipient = require('../models/CampaignRecipient');
const UserGroup = require('../models/UserGroup');
const User = require('../models/User');
const { dispatchQueue } = require('../queues/campaignQueues');
const { countAudience } = require('../services/audience');
const { sendTemplate } = require('../services/whatsappCloud');
const { sendWebPushToDoc } = require('../notifications/webPush');
const { normalizePhone } = require('../utils/phone');
const Seller = require('../models/Seller');
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const phoneField = (t) => (t === 'seller' ? 'businessPhone' : 'phone');

exports.searchAudience = async (req, res) => {
  const target = req.query.target === 'seller' ? 'seller' : 'user';
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return res.json({ success: true, items: [] });

  const rx = new RegExp(escapeRegex(q), 'i');
  const Model = target === 'seller' ? Seller : User;
  const pf = phoneField(target);
  const rows = await Model.find({ $or: [{ name: rx }, { email: rx }, { [pf]: rx }] })
    .select(`name email ${pf}`).limit(15).lean();

  res.json({
    success: true,
    items: rows.map((r) => ({ _id: r._id, name: r.name, email: r.email, phone: r[pf] })),
  });
};

exports.getGroup = async (req, res) => {
  if (!isId(req.params.id)) return fail(res, 400, 'Invalid id.');
  const g = await UserGroup.findById(req.params.id).lean();
  if (!g) return fail(res, 404, 'Group not found.');

  const Model = g.target === 'seller' ? Seller : User;
  const pf = phoneField(g.target);
  const members = await Model.find({ _id: { $in: g.memberIds } })
    .select(`name email ${pf}`).limit(500).lean();

  res.json({
    success: true,
    group: {
      _id: g._id, name: g.name, target: g.target,
      memberCount: g.memberIds.length,
      members: members.map((m) => ({ _id: m._id, name: m.name, phone: m[pf] })),
    },
  });
};
const isId = (v) => mongoose.Types.ObjectId.isValid(v);
const fail = (res, code, message) => res.status(code).json({ success: false, message });

function validate(b) {
  if (!b.name?.trim()) return 'Campaign name is required.';
  if (!b.channels?.whatsapp && !b.channels?.webPush) return 'Select at least one channel.';

  const a = b.audience || {};
  if (!['all', 'users', 'group', 'orders'].includes(a.kind)) return 'Invalid audience type.';
  if (['users', 'orders'].includes(a.kind) && (!Array.isArray(a.ids) || !a.ids.length || !a.ids.every(isId)))
    return 'Provide valid ids for this audience.';
  if (a.kind === 'group' && !isId(a.groupId)) return 'Provide a valid group.';
  if (a.kind === 'orders' && a.target === 'seller') return 'Order audiences are for customers.';
  if (a.kind === 'all' && b.confirmAll !== true) return 'Sending to everyone needs confirmAll: true.';

  if (b.channels.whatsapp) {
    if (!b.whatsapp?.templateName) return 'WhatsApp template name is required.';
    if (!Array.isArray(b.whatsapp.variables)) return 'WhatsApp variables must be an array.';
  }
  if (b.channels.webPush && (!b.webPush?.title || !b.webPush?.body)) return 'Web push needs a title and body.';
  return null;
}

async function enqueue(campaign, delayMs = 0) {
  await dispatchQueue.add('expand', { campaignId: String(campaign._id) }, {
    jobId: `dispatch_${campaign._id}`,
    delay: Math.max(0, delayMs),
  });
}

/* ───── campaigns ───── */

exports.createCampaign = async (req, res) => {
  try {
    const err = validate(req.body);
    if (err) return fail(res, 400, err);

    const { name, channels, audience, whatsapp, webPush, scheduledAt, sendNow } = req.body;
    const when = scheduledAt ? new Date(scheduledAt) : null;
    if (when && Number.isNaN(+when)) return fail(res, 400, 'Invalid scheduledAt.');

    const campaign = await Campaign.create({
      name, channels, audience, whatsapp, webPush,
      scheduledAt: when,
      createdBy: req.admin?.id,
      status: when && when > new Date() ? 'scheduled' : sendNow ? 'queued' : 'draft',
    });

    if (campaign.status === 'scheduled') await enqueue(campaign, when - Date.now());
    else if (campaign.status === 'queued') await enqueue(campaign);

    return res.status(201).json({ success: true, campaign });
  } catch (e) {
    console.error('createCampaign', e);
    return fail(res, 500, 'Could not create campaign.');
  }
};

exports.previewAudience = async (req, res) => {
  try {
    const a = req.body.audience || {};
    const count = await countAudience(a);
    return res.json({ success: true, count });
  } catch (e) {
    return fail(res, 500, 'Could not count audience.');
  }
};

exports.sendCampaign = async (req, res) => {
  const c = await Campaign.findOneAndUpdate(
    { _id: req.params.id, status: 'draft' },
    { status: 'queued' },
    { new: true }
  );
  if (!c) return fail(res, 409, 'Only draft campaigns can be sent.');
  await enqueue(c);
  return res.json({ success: true, campaign: c });
};

exports.cancelCampaign = async (req, res) => {
  const c = await Campaign.findOneAndUpdate(
    { _id: req.params.id, status: { $in: ['scheduled', 'queued', 'sending'] } },
    { status: 'cancelled' },
    { new: true }
  );
  if (!c) return fail(res, 409, 'This campaign can’t be cancelled.');
  return res.json({ success: true, campaign: c });
};

exports.listCampaigns = async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(50, parseInt(req.query.limit, 10) || 20);
  const [items, total] = await Promise.all([
    Campaign.find().sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Campaign.countDocuments(),
  ]);
  res.json({ success: true, items, total, page });
};

exports.getCampaign = async (req, res) => {
  if (!isId(req.params.id)) return fail(res, 400, 'Invalid id.');
  const c = await Campaign.findById(req.params.id).lean();
  if (!c) return fail(res, 404, 'Not found.');
  res.json({ success: true, campaign: c });
};

exports.getRecipients = async (req, res) => {
  const { channel = 'whatsapp', status } = req.query;
  if (!['whatsapp', 'webPush'].includes(channel)) return fail(res, 400, 'Invalid channel.');
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, parseInt(req.query.limit, 10) || 50);
  const q = { campaignId: req.params.id, ...(status ? { [`${channel}.status`]: status } : {}) };
  const [items, total] = await Promise.all([
    CampaignRecipient.find(q).sort({ _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
    CampaignRecipient.countDocuments(q),
  ]);
  res.json({ success: true, items, total, page });
};

/* ───── test send (use this to verify your template first) ───── */

exports.testSend = async (req, res) => {
  try {
    const { phone, userId, whatsapp, webPush } = req.body;
    const result = {};

    if (phone && whatsapp?.templateName) {
      try {
        const r = await sendTemplate({
          to: normalizePhone(phone),
          name: whatsapp.templateName,
          language: whatsapp.language || 'en',
          bodyParams: whatsapp.params || [],
        });
        result.whatsapp = { ok: true, wamid: r.wamid };
      } catch (e) {
        result.whatsapp = { ok: false, error: `${e.code || ''} ${e.message}` };
      }
    }

    if (userId && webPush?.title) {
      const doc = await User.findById(userId).select('name webPushSubscriptions').lean();
      const r = doc ? await sendWebPushToDoc(User, doc, webPush) : { sent: 0, failed: 0 };
      result.webPush = { ok: r.sent > 0, ...r };
    }
    res.json({ success: true, result });
  } catch (e) {
    fail(res, 500, 'Test send failed.');
  }
};

/* ───── groups ───── */

exports.createGroup = async (req, res) => {
  const { name, description, target = 'user', memberIds = [] } = req.body;
  if (!name?.trim()) return fail(res, 400, 'Group name is required.');
  const g = await UserGroup.create({ name, description, target, memberIds: memberIds.filter(isId) });
  res.status(201).json({ success: true, group: g });
};

exports.listGroups = async (req, res) => {
  const groups = await UserGroup.aggregate([
    { $project: { name: 1, description: 1, target: 1, createdAt: 1, memberCount: { $size: '$memberIds' } } },
    { $sort: { createdAt: -1 } },
  ]);
  res.json({ success: true, groups });
};

exports.addGroupMembers = async (req, res) => {
  const ids = (req.body.memberIds || []).filter(isId);
  const g = await UserGroup.findByIdAndUpdate(req.params.id, { $addToSet: { memberIds: { $each: ids } } }, { new: true });
  if (!g) return fail(res, 404, 'Group not found.');
  res.json({ success: true, memberCount: g.memberIds.length });
};

exports.removeGroupMembers = async (req, res) => {
  const ids = (req.body.memberIds || []).filter(isId);
  const g = await UserGroup.findByIdAndUpdate(req.params.id, { $pull: { memberIds: { $in: ids } } }, { new: true });
  if (!g) return fail(res, 404, 'Group not found.');
  res.json({ success: true, memberCount: g.memberIds.length });
};

exports.deleteGroup = async (req, res) => {
  await UserGroup.findByIdAndDelete(req.params.id);
  res.json({ success: true });
};