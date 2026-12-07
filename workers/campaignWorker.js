require('dotenv').config();
const mongoose = require('mongoose');
const { Worker, Queue } = require('bullmq');

const Campaign = require('../models/Campaign');
const CampaignRecipient = require('../models/CampaignRecipient');
const User = require('../models/User');
const Seller = require('../models/Seller');
const Order = require('../models/Order');
require('../models/UserGroup');

const { connection, webQueue, waQueue } = require('../queues/campaignQueues');
const { iterateAudience } = require('../services/audience');
const { sendTemplate } = require('../services/whatsappCloud');
const { sendWebPushToDoc } = require('../notifications/webPush');
const { normalizePhone } = require('../utils/phone');

const WA_RPS = parseInt(process.env.WA_CAMPAIGN_RPS, 10) || 40;
const WA_CONCURRENCY = parseInt(process.env.WA_CAMPAIGN_CONCURRENCY, 10) || 10;

/* ───────────── helpers ───────────── */

const chunk = (arr, n) => {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
};

const fmtDateTime = (d) =>
  d ? new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) : '';

const formatOrderAddress = (order) => {
  if (!order) return '';
  if (typeof order.deliveryAddress === 'string') return order.deliveryAddress;
  if (order.deliveryAddress && typeof order.deliveryAddress === 'object') {
    const a = order.deliveryAddress;
    return [a.street || a.addressLine1 || a.address, a.area || a.landmark, a.city, a.pincode]
      .filter(Boolean)
      .join(', ');
  }
  return [order.address, order.city, order.pincode].filter(Boolean).join(', ');
};

const isCancelled = async (id) => {
  const c = await Campaign.findById(id).select('status').lean();
  return !c || c.status === 'cancelled';
};

async function finalizeIfDone(campaignId) {
  const c = await Campaign.findById(campaignId).select('status expansionDone channels stats').lean();
  if (!c || c.status !== 'sending' || !c.expansionDone) return;
  const done = (ch) => {
    if (!c.channels[ch]) return true;
    const s = c.stats[ch];
    return s.sent + s.failed + s.skipped >= c.stats.total;
  };
  if (done('whatsapp') && done('webPush')) {
    await Campaign.updateOne({ _id: campaignId, status: 'sending' }, { status: 'completed', completedAt: new Date() });
  }
}

async function finish(rec, channel, status, error, wamid) {
  const r = await CampaignRecipient.updateOne(
    { _id: rec._id, [`${channel}.status`]: 'pending' },
    { $set: { [`${channel}.status`]: status, [`${channel}.error`]: error || undefined, [`${channel}.wamid`]: wamid, [`${channel}.at`]: new Date() } }
  );
  if (r.modifiedCount) {
    await Campaign.updateOne({ _id: rec.campaignId }, { $inc: { [`stats.${channel}.${status}`]: 1 } });
    await finalizeIfDone(rec.campaignId);
  }
}

const render = (text, name) => String(text || '').replace(/\{\{\s*name\s*\}\}/gi, name || 'there');

/* ───────────── 1) expand: audience → recipients → jobs ───────────── */

async function expand(job) {
  const { campaignId } = job.data;
  const c = await Campaign.findOneAndUpdate(
    { _id: campaignId, status: { $in: ['queued', 'scheduled'] } },
    { status: 'sending', startedAt: new Date() },
    { new: true }
  ).lean();
  if (!c) return;

  try {
    for await (const batch of iterateAudience(c.audience)) {
      if (await isCancelled(campaignId)) break;

      const docs = batch.map((b) => ({
        campaignId: c._id,
        target: c.audience.target,
        recipientId: b.recipientId,
        name: b.name,
        phone: b.phone,
        ctx: b.ctx,
        whatsapp: { status: c.channels.whatsapp ? 'pending' : 'off' },
        webPush: { status: c.channels.webPush ? 'pending' : 'off' },
      }));

      let inserted = [];
      try {
        inserted = await CampaignRecipient.insertMany(docs, { ordered: false });
      } catch (e) {
        if (e.insertedDocs) inserted = e.insertedDocs;
        else throw e;
      }
      if (!inserted.length) continue;

      await Campaign.updateOne({ _id: c._id }, { $inc: { 'stats.total': inserted.length } });

      if (c.channels.webPush) {
        for (const ids of chunk(inserted.map((d) => d._id), 100)) {
          await webQueue.add('batch', { campaignId, recipientIds: ids });
        }
      }
      if (c.channels.whatsapp) {
        await waQueue.addBulk(
          inserted.map((d) => ({
            name: 'send',
            data: { campaignId, rid: String(d._id) },
            opts: { jobId: `wa_${campaignId}_${d._id}` },
          }))
        );
      }
    }
    await Campaign.updateOne({ _id: c._id }, { expansionDone: true });
    await finalizeIfDone(campaignId);
  } catch (err) {
    console.error('expand failed', err);
    await Campaign.updateOne({ _id: c._id }, { status: 'failed' });
    throw err;
  }
}

/* ───────────── 2) WhatsApp: one job per recipient ───────────── */

async function findOrderForRecipient(rec) {
  if (rec.ctx?.orderId) {
    return Order.findById(rec.ctx.orderId).lean();
  }
  const last10 = String(rec.phone || '').replace(/\D/g, '').slice(-10);
  const orClauses = [{ userId: rec.recipientId }, { user: rec.recipientId }];
  if (last10.length === 10) orClauses.push({ phone: { $regex: `${last10}$` } });

  return Order.findOne({
    $or: orClauses,
    orderStatus: { $nin: ['delivered', 'completed', 'cancelled'] },
  })
    .sort({ createdAt: -1 })
    .lean();
}

async function resolveVarList(vars = [], rec, order) {
  const out = [];
  for (const v of vars) {
    let val = '';
    switch (v.source) {
      case 'static': val = v.value; break;
      case 'user.name': val = rec.name; break;
      case 'order.customOrderId': val = order?.customOrderId; break;
      case 'order.eventDateTime': val = fmtDateTime(order?.scheduledDelivery); break;
      case 'order.totalAmount': val = order ? Number(order.totalAmount || 0).toFixed(0) : ''; break;
      case 'order.paymentStatus': val = order?.paymentStatus || ''; break;
      case 'order.deliveryAddress': val = formatOrderAddress(order); break;
      default: break;
    }
    val = String(val ?? '').trim() || v.fallback || '';
    if (!val) return null;
    out.push(v.paramName ? { paramName: v.paramName, text: val } : val);
  }
  return out;
}

async function resolveAllVariables(waConfig, rec) {
  const headerVars = waConfig.headerVariables || [];
  const bodyVars = waConfig.variables || [];
  const needsOrder = [...headerVars, ...bodyVars].some((v) => v.source.startsWith('order.'));
  const order = needsOrder ? await findOrderForRecipient(rec) : null;

  const headerParams = await resolveVarList(headerVars, rec, order);
  if (!headerParams) return null;

  const bodyParams = await resolveVarList(bodyVars, rec, order);
  if (!bodyParams) return null;

  return { headerParams, bodyParams };
}

let waWorker;
async function sendWhatsApp(job) {
  const rec = await CampaignRecipient.findById(job.data.rid).lean();
  if (!rec || rec.whatsapp.status !== 'pending') return;

  const c = await Campaign.findById(job.data.campaignId).lean();
  if (!c || c.status === 'cancelled') return finish(rec, 'whatsapp', 'skipped', 'cancelled');

  const to = normalizePhone(rec.phone);
  if (to.length < 11) return finish(rec, 'whatsapp', 'skipped', 'no_phone');

  const resolved = await resolveAllVariables(c.whatsapp || {}, rec);
  if (!resolved) return finish(rec, 'whatsapp', 'skipped', 'missing_variable');

  try {
    const { wamid } = await sendTemplate({
      to,
      name: c.whatsapp.templateName,
      language: c.whatsapp.language,
      headerImageUrl: c.whatsapp.headerImageUrl || undefined,
      headerParams: resolved.headerParams,
      bodyParams: resolved.bodyParams,
    });
    await finish(rec, 'whatsapp', 'sent', null, wamid);
  } catch (err) {
    if (err.code === 130429 || err.code === 80007) {
      await waWorker.rateLimit(30000);
      throw Worker.RateLimitError();
    }
    const lastAttempt = job.attemptsMade + 1 >= (job.opts.attempts || 1);
    if (err.retryable && !lastAttempt) throw err;
    await finish(rec, 'whatsapp', 'failed', `${err.code || err.status || ''} ${err.message}`.trim());
  }
}

/* ───────────── 3) Web push: batches ───────────── */

async function sendWebBatch(job) {
  const { campaignId, recipientIds } = job.data;
  const c = await Campaign.findById(campaignId).lean();
  const recs = await CampaignRecipient.find({ _id: { $in: recipientIds }, 'webPush.status': 'pending' }).lean();
  if (!recs.length) return;

  if (!c || c.status === 'cancelled') {
    for (const r of recs) await finish(r, 'webPush', 'skipped', 'cancelled');
    return;
  }

  const Model = c.audience.target === 'seller' ? Seller : User;
  const docs = await Model.find({ _id: { $in: recs.map((r) => r.recipientId) } })
    .select('name webPushSubscriptions').lean();
  const byId = new Map(docs.map((d) => [String(d._id), d]));
  const w = c.webPush;

  for (const group of chunk(recs, 25)) {
    await Promise.all(group.map(async (rec) => {
      const doc = byId.get(String(rec.recipientId));
      if (!doc?.webPushSubscriptions?.length) return finish(rec, 'webPush', 'skipped', 'no_subscription');
      const name = doc.name || rec.name;
      try {
        const r = await sendWebPushToDoc(Model, doc, {
          title: render(w.title, name),
          body: render(w.body, name),
          url: w.url,
          icon: w.icon,
          badge: w.badge,
          image: w.image,
          tag: w.tag || `campaign-${campaignId}`,
          requireInteraction: w.requireInteraction,
          actions: w.actions,
          data: { campaignId: String(campaignId) },
        });
        if (r.sent > 0) await finish(rec, 'webPush', 'sent');
        else await finish(rec, 'webPush', 'failed', 'all_devices_failed');
      } catch (e) {
        await finish(rec, 'webPush', 'failed', e.message);
      }
    }));
  }
}

/* ───────────── boot ───────────── */

let started = false;
let workers = [];
let sweepTimer = null;
let dispatchQueue = null;

async function recoverStuckCampaigns() {
  const stuck = await Campaign.find({
    $or: [
      { status: 'queued' },
      { status: 'scheduled', scheduledAt: { $lte: new Date() } },
    ],
  }).select('_id').limit(50).lean();

  for (const c of stuck) {
    await dispatchQueue.add(
      'dispatch',
      { campaignId: String(c._id) },
      { jobId: `recover_${c._id}`, removeOnComplete: true, removeOnFail: true }
    );
  }
  if (stuck.length) console.log(`📣 Recovered ${stuck.length} waiting campaign(s)`);
}

async function startCampaignWorkers() {
  if (started) return;
  started = true;

  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(process.env.MONGO_URI || process.env.MONGODB_URI);
  }

  const dispatchWorker = new Worker('campaign-dispatch', expand, { connection, concurrency: 2 });
  const webWorker = new Worker('campaign-web', sendWebBatch, { connection, concurrency: 5 });
  waWorker = new Worker('campaign-wa', sendWhatsApp, {
    connection,
    concurrency: WA_CONCURRENCY,
    limiter: { max: WA_RPS, duration: 1000 },
  });
  workers = [dispatchWorker, webWorker, waWorker];
  workers.forEach((w) => w.on('error', (e) => console.error('[campaign worker]', e.message)));

  dispatchQueue = new Queue('campaign-dispatch', { connection });

  await recoverStuckCampaigns();
  sweepTimer = setInterval(
    () => recoverStuckCampaigns().catch((e) => console.error('[campaign sweep]', e.message)),
    60 * 1000
  );

  console.log(`📣 Campaign workers running (WhatsApp ${WA_RPS}/s)`);
}

async function stopCampaignWorkers() {
  clearInterval(sweepTimer);
  await Promise.all(workers.map((w) => w.close()));
}

module.exports = { startCampaignWorkers, stopCampaignWorkers };

if (require.main === module) {
  startCampaignWorkers().catch((e) => {
    console.error('Campaign worker failed to start', e);
    process.exit(1);
  });
  ['SIGTERM', 'SIGINT'].forEach((s) =>
    process.on(s, async () => {
      await stopCampaignWorkers();
      process.exit(0);
    })
  );
}