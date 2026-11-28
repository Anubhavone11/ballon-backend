const webpush = require('web-push');
const { log } = require('../utils/pushLog');

const publicKey = process.env.VAPID_PUBLIC_KEY;
const privateKey = process.env.VAPID_PRIVATE_KEY;

const DEFAULT_ICON = process.env.WEB_PUSH_ICON || '/image.png';
const DEFAULT_BADGE = process.env.WEB_PUSH_BADGE || '/image.png';

if (publicKey && privateKey) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:support@decoryy.com',
    publicKey,
    privateKey
  );
  log('server:vapid-ok');
} else {
  log('server:vapid-MISSING', { hasPublic: !!publicKey, hasPrivate: !!privateKey }, 'error');
}

function webUrlFor(m) {
  if (m.to === 'seller') return '/dashboard/profile';
  return m.route || '/account';
}

// Core sender: works on a doc you already loaded. Returns { sent, failed }.
async function sendWebPushToDoc(Model, doc, opts) {
  const who = String(doc?._id || '');
  const subs = doc?.webPushSubscriptions || [];
  if (!publicKey || !privateKey) throw new Error('VAPID keys missing');
  if (!subs.length) return { sent: 0, failed: 0 };

  const { title, body, url, tag, icon, badge, image, requireInteraction, actions, data } = opts;
  const payload = JSON.stringify({
    title,
    body,
    url: url || '/',
    tag,
    icon: icon || DEFAULT_ICON,
    badge: badge || DEFAULT_BADGE,
    ...(image ? { image } : {}),
    ...(requireInteraction ? { requireInteraction: true } : {}),
    ...(actions?.length ? { actions } : {}),
    ...(data ? { data } : {}),
  });

  let sent = 0;
  let failed = 0;
  const dead = [];

  await Promise.all(
    subs.map(async (sub) => {
      const host = (() => { try { return new URL(sub.endpoint).host; } catch { return '?'; } })();
      try {
        const r = await webpush.sendNotification(sub, payload, { TTL: 60 * 60 * 24 });
        sent += 1;
        log('send:ok', { who, host, status: r.statusCode });
      } catch (err) {
        failed += 1;
        log('send:FAILED', { who, host, status: err.statusCode, msg: err.body || err.message }, 'error');
        if (err.statusCode === 404 || err.statusCode === 410) dead.push(sub.endpoint);
      }
    })
  );

  if (dead.length) {
    await Model.updateOne({ _id: doc._id }, { $pull: { webPushSubscriptions: { endpoint: { $in: dead } } } });
    log('send:removed-dead', { who, count: dead.length });
  }
  return { sent, failed };
}

// Backwards compatible with your existing emit() code
async function sendWebPush(Model, id, opts) {
  if (!Model || !id) return;
  const doc = await Model.findById(id).select('webPushSubscriptions').lean();
  if (!doc) return;
  return sendWebPushToDoc(Model, doc, opts);
}

module.exports = { sendWebPush, sendWebPushToDoc, webUrlFor, publicKey };