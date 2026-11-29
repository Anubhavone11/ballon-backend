// workers/abandonedReminders.js
const cron = require('node-cron');
const User = require('../models/User');
const Cart = require('../models/Cart');
const ActivityLog = require('../models/ActivityLog');
const { sendWebPushToDoc } = require('../notifications/webPush');
const { log } = require('../utils/pushLog');

const CHECKOUT_DELAY_MIN = 15;   // checkout started, no order after this long
const CART_DELAY_MIN = 30;       // item in cart, no activity after this long
const MAX_AGE_HOURS = 24;        // don't remind about anything older than this

const ago = (min) => new Date(Date.now() - min * 60 * 1000);

async function sendTo(user, opts) {
  try {
    return await sendWebPushToDoc(User, user, opts);
  } catch (e) {
    log('abandoned:send-error', { msg: e.message }, 'error');
  }
}

// ---------------- Abandoned checkout ----------------
async function processAbandonedCheckouts() {
  const started = await ActivityLog.aggregate([
    {
      $match: {
        action: 'checkout_started',
        user: { $ne: null },
        reminderSent: { $ne: true },
        createdAt: { $lte: ago(CHECKOUT_DELAY_MIN), $gte: ago(MAX_AGE_HOURS * 60) },
      },
    },
    { $sort: { createdAt: -1 } },
    { $group: { _id: '$user', startedAt: { $first: '$createdAt' } } },
  ]);

  for (const row of started) {
    // Did they complete an order after starting checkout?
    const completed = await ActivityLog.exists({
      user: row._id,
      action: 'checkout_completed',
      createdAt: { $gte: row.startedAt },
    });

    // Claim all pending logs for this user (prevents double-send if 2 instances run)
    const claim = await ActivityLog.updateMany(
      { user: row._id, action: 'checkout_started', reminderSent: { $ne: true } },
      { $set: { reminderSent: true } }
    );
    if (completed || !claim.modifiedCount) continue;

    const user = await User.findById(row._id).select('name webPushSubscriptions').lean();
    if (!user) continue;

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
    updatedAt: { $lte: ago(CART_DELAY_MIN), $gte: ago(MAX_AGE_HOURS * 60) },
  }).lean();

  for (const cart of carts) {
    // Claim it (timestamps:false so updatedAt isn't bumped)
    const claimed = await Cart.findOneAndUpdate(
      { _id: cart._id, reminderSent: { $ne: true } },
      { $set: { reminderSent: true } },
      { timestamps: false }
    );
    if (!claimed) continue;

    const user = await User.findOne({ email: cart.userId })
      .select('name webPushSubscriptions').lean();
    if (!user) continue;

    // Skip if they already got a checkout reminder recently
    const recentCheckout = await ActivityLog.exists({
      user: user._id,
      action: 'checkout_started',
      createdAt: { $gte: ago(MAX_AGE_HOURS * 60) },
    });
    if (recentCheckout) continue;

    const first = cart.items[0]?.name;
    const more = cart.items.length - 1;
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
  cron.schedule('*/5 * * * *', async () => {
    try {
      await processAbandonedCheckouts();
      await processAbandonedCarts();
    } catch (e) {
      log('abandoned:job-error', { msg: e.message }, 'error');
    }
  });
  log('abandoned:job-started');
}

module.exports = { start };