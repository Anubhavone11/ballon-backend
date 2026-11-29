// workers/abandonedReminders.js
const cron = require('node-cron');
const User = require('../models/User');
const Cart = require('../models/Cart');
const ActivityLog = require('../models/ActivityLog');
const { sendWebPushToDoc } = require('../notifications/webPush');

const CHECKOUT_DELAY_MIN = Number(process.env.CHECKOUT_DELAY_MIN) || 15;
const CART_DELAY_MIN = Number(process.env.CART_DELAY_MIN) || 30;
// Minimum gap between two reminders of the same kind to the same user.
// Set REMINDER_COOLDOWN_MIN=0 in .env while testing.
const COOLDOWN_MIN =
  process.env.REMINDER_COOLDOWN_MIN !== undefined ? Number(process.env.REMINDER_COOLDOWN_MIN) : 60;
const MAX_AGE_HOURS = 24;

const ago = (min) => new Date(Date.now() - min * 60 * 1000);
const rlog = (msg, data) =>
  console.log(`[REMINDER] ${new Date().toISOString()} ${msg}`, data ? JSON.stringify(data) : '');

async function sendTo(user, opts) {
  try {
    const r = await sendWebPushToDoc(User, user, opts);
    rlog(`📨 push attempted (${opts.tag})`, {
      user: String(user._id),
      subscriptions: (user.webPushSubscriptions || []).length,
      sent: r?.sent,
      failed: r?.failed,
    });
    if (!(user.webPushSubscriptions || []).length) {
      rlog('⚠ user has NO push subscription, nothing delivered', { user: String(user._id) });
    }
    return r;
  } catch (e) {
    console.error('[REMINDER] send error:', e.message);
  }
}

// ---------------- Abandoned checkout ----------------
async function processAbandonedCheckouts() {
  // Latest unreminded checkout start per user; delay counts from the LAST visit.
  const pending = await ActivityLog.aggregate([
    {
      $match: {
        action: 'checkout_started',
        user: { $ne: null },
        reminderSent: { $ne: true },
        createdAt: { $gte: ago(MAX_AGE_HOURS * 60) },
      },
    },
    { $group: { _id: '$user', lastAt: { $max: '$createdAt' } } },
  ]);

  const due = pending.filter((p) => p.lastAt <= ago(CHECKOUT_DELAY_MIN));
  rlog('checkout scan', { waitingUsers: pending.length, dueNow: due.length, delayMin: CHECKOUT_DELAY_MIN });

  for (const row of due) {
    const uid = String(row._id);

    if (COOLDOWN_MIN > 0) {
      const recent = await ActivityLog.exists({
        user: row._id,
        action: 'checkout_started',
        reminderSent: true,
        updatedAt: { $gte: ago(COOLDOWN_MIN) },
      });
      if (recent) {
        rlog('checkout skip: cooldown active', { user: uid });
        continue;
      }
    }

    const completed = await ActivityLog.exists({
      user: row._id,
      action: 'checkout_completed',
      createdAt: { $gte: row.lastAt },
    });

    // Claim only logs up to lastAt, so a newer visit stays pending
    const claim = await ActivityLog.updateMany(
      {
        user: row._id,
        action: 'checkout_started',
        reminderSent: { $ne: true },
        createdAt: { $lte: row.lastAt },
      },
      { $set: { reminderSent: true } }
    );

    if (completed) {
      rlog('checkout skip: user already ordered', { user: uid });
      continue;
    }
    if (!claim.modifiedCount) {
      rlog('checkout skip: already claimed', { user: uid });
      continue;
    }

    const user = await User.findById(row._id).select('name webPushSubscriptions').lean();
    if (!user) {
      rlog('checkout skip: user not found', { user: uid });
      continue;
    }

    rlog('checkout → sending reminder', { user: uid, name: user.name });
    await sendTo(user, {
      title: 'You left something behind 🛒',
      body: 'Your order is almost done. Complete your checkout before it sells out!',
      url: '/checkout',
      tag: 'abandoned-checkout',
    });
  }
}

// ---------------- Abandoned cart ----------------
async function processAbandonedCarts() {
  const carts = await Cart.find({
    'items.0': { $exists: true },
    reminderSent: { $ne: true },
    lastActivityAt: { $lte: ago(CART_DELAY_MIN), $gte: ago(MAX_AGE_HOURS * 60) },
  }).lean();

  rlog('cart scan', { dueNow: carts.length, delayMin: CART_DELAY_MIN });

  for (const cart of carts) {
    const email = cart.userId;

    if (COOLDOWN_MIN > 0 && cart.lastReminderAt && cart.lastReminderAt > ago(COOLDOWN_MIN)) {
      rlog('cart skip: cooldown active', { email });
      continue;
    }

    const user = await User.findOne({ email })
      .select('name webPushSubscriptions').lean();
    if (!user) {
      rlog('cart skip: no user with this email', { email });
      continue;
    }

    // The checkout reminder handles users who recently reached checkout
    const recentCheckout = await ActivityLog.exists({
      user: user._id,
      action: 'checkout_started',
      createdAt: { $gte: ago(Math.max(COOLDOWN_MIN, CART_DELAY_MIN)) },
    });
    if (recentCheckout) {
      rlog('cart skip: recent checkout, checkout reminder covers it', { email });
      continue;
    }

    // Claim only if the cart hasn't been touched since we read it
    const claimed = await Cart.findOneAndUpdate(
      { _id: cart._id, reminderSent: { $ne: true }, lastActivityAt: cart.lastActivityAt },
      { $set: { reminderSent: true, lastReminderAt: new Date() } },
      { timestamps: false }
    );
    if (!claimed) {
      rlog('cart skip: cart changed or already claimed', { email });
      continue;
    }

    const first = cart.items[0]?.name;
    const more = cart.items.length - 1;
    rlog('cart → sending reminder', { email, items: cart.items.length });
    await sendTo(user, {
      title: 'Your cart is waiting 🎈',
      body: first
        ? `${first}${more > 0 ? ` and ${more} more item${more > 1 ? 's' : ''}` : ''} still in your cart.`
        : 'You have items in your cart.',
      url: '/cart',
      tag: 'abandoned-cart',
      image: cart.items[0]?.images?.[0] || cart.items[0]?.image || undefined,
    });
  }
}

function start() {
  const schedule = process.env.REMINDER_CRON || '*/5 * * * *';
  cron.schedule(schedule, async () => {
    rlog('⏱ tick: job running');
    try {
      await processAbandonedCheckouts();
      await processAbandonedCarts();
    } catch (e) {
      console.error('[REMINDER] job error:', e);
    }
  });
  rlog('job started', { schedule, CHECKOUT_DELAY_MIN, CART_DELAY_MIN, COOLDOWN_MIN });
}

module.exports = { start };