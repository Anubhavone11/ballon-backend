const axios = require('axios');
const crypto = require('crypto');
const mongoose = require('mongoose');
require('dotenv').config();
const Order = require('../models/Order');
const Counter = require('../models/Counter');
const Seller = require('../models/Seller');
const Product = require('../models/Product');
const commissionController = require('./commissionController');
const validateSchedule = require('../utils/validateSchedule');
const { reserveCitySlot, releaseCitySlot } = require('../utils/slotManager');
const { emit } = require('../notifications');
const {
  sendOrderConfirmationEmail,
  sendOrderConfirmationWhatsApp,
  sendPaymentReceivedWhatsApp,
  sanitizeItems,
  checkAvailability,
} = require('./orderController');

// ---------------------------------------------------------------------------
// PhonePe plumbing
// ---------------------------------------------------------------------------
const phonePeEnv = () => process.env.PHONEPE_ENV || 'sandbox';
const pgBase = () =>
  phonePeEnv() === 'production'
    ? 'https://api.phonepe.com/apis/pg'
    : 'https://api-preprod.phonepe.com/apis/pg-sandbox';

let oauthToken = null;
let tokenExpiry = null;
let tokenPromise = null;

async function fetchPhonePeToken() {
  const clientId = process.env.PHONEPE_CLIENT_ID;
  const clientSecret = process.env.PHONEPE_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    throw new Error('PhonePe OAuth credentials not configured');
  }

  const oauthUrl =
    phonePeEnv() === 'production'
      ? 'https://api.phonepe.com/apis/identity-manager/v1/oauth/token'
      : 'https://api-preprod.phonepe.com/apis/pg-sandbox/v1/oauth/token';

  console.log('Getting PhonePe OAuth token from:', oauthUrl);

  try {
    const response = await axios.post(
      oauthUrl,
      new URLSearchParams({
        client_id: clientId,
        client_version: '1',
        client_secret: clientSecret,
        grant_type: 'client_credentials',
      }),
      {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 10000,
      }
    );

    if (!response.data || !response.data.access_token) {
      throw new Error('Invalid OAuth response from PhonePe');
    }

    oauthToken = response.data.access_token;
    tokenExpiry = response.data.expires_at
      ? new Date(response.data.expires_at * 1000 - 60 * 1000)
      : new Date(Date.now() + 55 * 60 * 1000);

    console.log('PhonePe OAuth token obtained, expires at:', tokenExpiry);
    return oauthToken;
  } catch (error) {
    console.error('PhonePe OAuth token error:', error.response?.data || error.message);
    if (error.response?.data?.code === 'INVALID_CLIENT') {
      throw new Error(
        'PhonePe credentials are invalid. Check PHONEPE_CLIENT_ID and PHONEPE_CLIENT_SECRET (and that PHONEPE_ENV matches them).'
      );
    }
    throw new Error('Failed to get PhonePe OAuth token');
  }
}

async function getPhonePeToken() {
  if (oauthToken && tokenExpiry && new Date() < tokenExpiry) return oauthToken;
  if (!tokenPromise) {
    tokenPromise = fetchPhonePeToken().finally(() => {
      tokenPromise = null;
    });
  }
  return tokenPromise;
}

async function callPhonePe({ method, url, data, timeout = 15000 }) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await getPhonePeToken();
    try {
      return await axios({
        method,
        url,
        data,
        timeout,
        headers: { 'Content-Type': 'application/json', Authorization: `O-Bearer ${token}` },
      });
    } catch (err) {
      if (err.response?.status === 401 && attempt === 0) {
        oauthToken = null;
        tokenExpiry = null;
        continue;
      }
      throw err;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const newMerchantOrderId = () => `MT${Date.now()}${Math.random().toString(36).slice(2, 8)}`;

const cleanKey = (k) =>
  typeof k === 'string' && k.length >= 8 && k.length <= 100 ? k : null;

const findOrderByPhonePeIds = (...ids) => {
  const list = ids.filter(Boolean).map(String);
  if (!list.length) return Promise.resolve(null);

  const objectIds = list.filter((id) => mongoose.Types.ObjectId.isValid(id));
  const orConditions = [
    { phonepeMerchantOrderId: { $in: list } },
    { phonepeMerchantOrderIds: { $in: list } },
    { transactionId: { $in: list } },
  ];
  if (objectIds.length) {
    orConditions.push({ _id: { $in: objectIds } });
  }

  return Order.findOne({ $or: orConditions });
};

// Atomic: flips slotReserved first, so a slot can never be released twice
// (webhook, status poll, user-return and expiry job can all race each other).
const releaseSlotHold = async (order) => {
  if (!order?.address?.city || !order.scheduledDelivery) return;
  const r = await Order.updateOne(
    { _id: order._id, slotReserved: true },
    { $set: { slotReserved: false } }
  );
  if (r.modifiedCount === 1) {
    await releaseCitySlot(order.address.city, order.scheduledDelivery).catch((err) =>
      console.error('[PhonePe] Failed to release city slot:', err.message)
    );
  }
};

const deleteUnpaidOrderAndReleaseSlot = async (orderId, reason = 'Payment failed or cancelled') => {
  const order = await Order.findOne({
    _id: orderId,
    paymentMethod: { $in: ['phonepe', 'online'] },
    paymentStatus: { $in: ['pending', 'processing', 'failed'] },
  });

  if (!order) return false;

  await releaseSlotHold(order);

  await Order.deleteOne({
    _id: order._id,
    paymentStatus: { $in: ['pending', 'processing', 'failed'] },
  });

  console.log(`[PhonePe] Removed unpaid online order #${order.customOrderId || order._id} (${reason})`);
  return true;
};

// Returns:
//   PhonePe data object  -> PhonePe answered (state may be COMPLETED / FAILED / PENDING)
//   { state: 'NONE' }    -> no payment was ever started for this order
//   null                 -> PhonePe could not be reached (never delete in this case)
const lookupPhonePeState = async (order) => {
  const ids = [
    ...new Set(
      [order.phonepeMerchantOrderId, ...(order.phonepeMerchantOrderIds || []), order.transactionId]
        .filter(Boolean)
        .map(String)
    ),
  ];
  if (!ids.length) return { state: 'NONE' };

  let found = null;
  let reached = false;
  for (const id of ids) {
    try {
      const r = await callPhonePe({
        method: 'get',
        url: `${pgBase()}/checkout/v2/order/${encodeURIComponent(id)}/status`,
      });
      reached = true;
      if (r?.data?.state === 'COMPLETED') return r.data;
      if (!found) found = r?.data;
    } catch (e) {
      if (e.response?.status === 404) reached = true;
      else console.error('[PhonePe] status lookup error for', id, e.response?.data || e.message);
    }
  }
  if (!reached) return null;
  return found || { state: 'NONE' };
};

const amountMatches = (order, paidPaise) => {
  const paid = Number(paidPaise);
  if (!Number.isFinite(paid) || paid <= 0) return true;
  const expectedRupees = order.paymentMethod === 'cod' ? Number(order.upfrontAmount) : Number(order.totalAmount);
  const expected = Math.round(expectedRupees * 100);
  if (!Number.isFinite(expected) || expected <= 0) return true;
  return Math.abs(paid - expected) <= 100;
};

const upstreamFailure = (error) => {
  const status = error.response?.status;
  console.error('PhonePe API error:', status, error.response?.data || error.message);
  if (!error.response || status === 429 || status >= 500) {
    return {
      status: 503,
      body: { success: false, message: 'The payment service is busy. Please try again in a moment.' },
    };
  }
  return {
    status: 502,
    body: { success: false, message: 'We could not start the payment. Please try again or contact support.' },
  };
};

// ---------------------------------------------------------------------------
// Start a payment
// ---------------------------------------------------------------------------
async function initiatePayment(body) {
  try {
    const {
      amount,
      customerName,
      email,
      phone,
      address,
      city,
      pincode,
      country,
      items,
      addOns,
      shippingCost,
      codExtraCharge,
      finalTotal,
      paymentMethod,
      upfrontAmount,
      remainingAmount,
      sellerToken,
      couponCode,
      scheduledDelivery,
      idempotencyKey,
    } = body;

    const frontendUrl = process.env.FRONTEND_URL;
    const backendUrl = process.env.BACKEND_URL;

    if (!process.env.PHONEPE_CLIENT_ID || !process.env.PHONEPE_CLIENT_SECRET) {
      console.error('PhonePe credentials not configured');
      return { status: 500, body: { success: false, message: 'Payment gateway not configured. Please contact support.' } };
    }
    if (!frontendUrl || !backendUrl) {
      console.error('URL configuration missing:', { frontendUrl: !!frontendUrl, backendUrl: !!backendUrl });
      return { status: 500, body: { success: false, message: 'Application configuration missing. Please contact support.' } };
    }

    const payAmount = Number(amount);
    if (!Number.isFinite(payAmount) || payAmount <= 0) {
      return { status: 400, body: { success: false, message: 'Invalid amount provided' } };
    }

    if (!customerName || !phone) {
      return { status: 400, body: { success: false, message: 'Customer details are required' } };
    }
    const cleanEmail = email ? String(email).trim() : '';

    const isCod = paymentMethod === 'cod';
    const expected = isCod ? Number(upfrontAmount) : Number(finalTotal);
    if (Number.isFinite(expected) && Math.abs(expected - payAmount) > 0.5) {
      return { status: 400, body: { success: false, message: 'The payment amount does not match your order. Please refresh and try again.' } };
    }

    if (scheduledDelivery) {
      const scheduleError = validateSchedule(scheduledDelivery);
      if (scheduleError) return { status: 400, body: { success: false, message: scheduleError } };
    }

    const sanitized = sanitizeItems(items);
    if (sanitized.error) return { status: 400, body: { success: false, message: sanitized.error } };
    const cleanedItems = sanitized.items;

    const cleanedAddOns = Array.isArray(addOns)
      ? addOns
          .filter((a) => a && a.name)
          .map((a) => ({
            name: String(a.name),
            price: Math.max(0, Number(a.price || 0)),
            quantity: Math.max(1, parseInt(a.quantity, 10) || 1),
            image: a.image || '',
          }))
      : [];

    const key = cleanKey(idempotencyKey);
    let order = key ? await Order.findOne({ idempotencyKey: key }) : null;

    if (order) {
      if (order.paymentStatus === 'completed' || order.paymentStatus === 'pending_upfront') {
        return {
          status: 200,
          body: {
            success: true,
            alreadyPaid: true,
            orderId: order.phonepeMerchantOrderId || order.transactionId,
            merchantOrderId: order.phonepeMerchantOrderId,
            order,
          },
        };
      }
      if (!['pending', 'failed', 'processing'].includes(order.paymentStatus)) {
        return { status: 409, body: { success: false, message: 'This order can no longer be paid. Please place a new order.' } };
      }

      if (order.orderStatus === 'cancelled') {
        if (order.cancelledBy !== 'system') {
          return { status: 409, body: { success: false, message: 'This order was cancelled. Please place a new order.' } };
        }
        await Order.updateOne(
          { _id: order._id },
          { $set: { orderStatus: 'processing', cancelReason: '' }, $unset: { cancelledAt: 1, cancelledBy: 1 } }
        );
        order.orderStatus = 'processing';
      }

      // Retry after the user came back: the slot was freed, so take it again
      if (!order.slotReserved && order.scheduledDelivery && order.address?.city) {
        try {
          await reserveCitySlot(order.address.city, order.scheduledDelivery);
          await Order.updateOne({ _id: order._id }, { $set: { slotReserved: true } });
          order.slotReserved = true;
        } catch (slotErr) {
          return {
            status: slotErr.status || 409,
            body: { success: false, code: slotErr.code, message: slotErr.message },
          };
        }
      }
    } else {
      const resolvedAddress =
        address && typeof address === 'object'
          ? address
          : { street: address, city: city || '', pincode: pincode || '', country: country || 'India' };

      const availability = await checkAvailability(cleanedItems, resolvedAddress?.city);
      if (!availability.ok) {
        return {
          status: availability.status || 409,
          body: { success: false, code: availability.code, message: availability.message },
        };
      }

      let reservedSlot = null;
      if (scheduledDelivery && resolvedAddress?.city) {
        try {
          reservedSlot = await reserveCitySlot(resolvedAddress.city, scheduledDelivery);
        } catch (slotErr) {
          return {
            status: slotErr.status || 409,
            body: { success: false, code: slotErr.code, message: slotErr.message },
          };
        }
      }

      let customOrderId;
      try {
        const orderNumber = await Counter.getNextSequence('order');
        customOrderId = `decorationcelebration${orderNumber}`;
      } catch (counterErr) {
        console.warn('Counter sequence error, using timestamp fallback:', counterErr.message);
        customOrderId = `decorationcelebration${Date.now()}`;
      }

      const doc = new Order({
        customOrderId,
        customerName,
        email: cleanEmail,
        phone,
        address: resolvedAddress,
        items: cleanedItems,
        addOns: cleanedAddOns,
        totalAmount: Number(finalTotal) || payAmount,
        shippingCost: Number(shippingCost) || 0,
        codExtraCharge: Number(codExtraCharge) || 0,
        finalTotal: Number(finalTotal) || payAmount,
        paymentMethod: paymentMethod || 'online',
        paymentStatus: 'pending',
        upfrontAmount: Number(upfrontAmount) || 0,
        remainingAmount: Number(remainingAmount) || 0,
        sellerToken: sellerToken || undefined,
        couponCode: couponCode || undefined,
        scheduledDelivery: scheduledDelivery ? new Date(scheduledDelivery) : null,
        idempotencyKey: key || undefined,
        slotReserved: Boolean(reservedSlot),
      });

      try {
        order = await doc.save();
        console.log(`[createPhonePeOrder] Pending order created: ${customOrderId}`);
      } catch (saveErr) {
        if (reservedSlot) await releaseCitySlot(reservedSlot.city, scheduledDelivery);
        if (key && saveErr && saveErr.code === 11000) {
          order = await Order.findOne({ idempotencyKey: key });
        }
        if (!order) throw saveErr;
      }
    }

    const merchantOrderId = newMerchantOrderId();
    await Order.updateOne(
      { _id: order._id },
      {
        $set: { phonepeMerchantOrderId: merchantOrderId, paymentStatus: 'pending' },
        $addToSet: { phonepeMerchantOrderIds: merchantOrderId },
      }
    );

    const payload = {
      merchantOrderId,
      amount: Math.round(payAmount * 100),
      expireAfter: 1200,
      metaInfo: {
        udf1: customerName,
        udf2: cleanEmail,
        udf3: phone,
        udf4: sellerToken || '',
        udf5: couponCode || '',
        udf6: upfrontAmount ? `upfront:${upfrontAmount}` : '',
        udf7: remainingAmount ? `remaining:${remainingAmount}` : '',
      },
      paymentFlow: {
        type: 'PG_CHECKOUT',
        message: isCod
          ? `Upfront payment ₹${upfrontAmount} for COD order ${merchantOrderId}`
          : `Payment for order ${merchantOrderId}`,
        merchantUrls: {
          redirectUrl: `${frontendUrl.replace(/\/+$/, '')}/payment/status?orderId=${merchantOrderId}`,
        },
      },
    };

    console.log(`Making PhonePe API request for order ${order.customOrderId}`);

    let response;
    try {
      response = await callPhonePe({
        method: 'post',
        url: `${pgBase()}/checkout/v2/pay`,
        data: payload,
        timeout: 15000,
      });
    } catch (apiErr) {
      await deleteUnpaidOrderAndReleaseSlot(order._id, 'PhonePe gateway init error');
      return upstreamFailure(apiErr);
    }

    const result = response?.data;
    if (result && result.orderId && result.redirectUrl) {
      await Order.updateOne({ _id: order._id }, { $set: { transactionId: result.orderId } });
      order.transactionId = result.orderId;

      return {
        status: 200,
        body: {
          success: true,
          redirectUrl: result.redirectUrl,
          orderId: merchantOrderId,
          phonepeOrderId: result.orderId,
          merchantOrderId,
          dbOrderId: order._id,
          state: result.state,
          order,
        },
      };
    }

    console.error('PhonePe payment initiation failed:', result);
    await deleteUnpaidOrderAndReleaseSlot(order._id, 'PhonePe returned no redirectUrl');
    return {
      status: 502,
      body: {
        success: false,
        message: 'We could not start the payment. Please try again or contact support.',
      },
    };
  } catch (error) {
    console.error('PhonePe order error:', error.response?.data || error.message);
    return { status: 500, body: { success: false, message: 'Failed to create PhonePe order' } };
  }
}

const inflightPayments = new Map();

exports.createPhonePeOrder = async (req, res) => {
  const key = cleanKey(req.body?.idempotencyKey);

  try {
    if (key && inflightPayments.has(key)) {
      const shared = await inflightPayments.get(key);
      return res.status(shared.status).json(shared.body);
    }

    const run = initiatePayment(req.body || {});
    if (key) inflightPayments.set(key, run);

    try {
      const result = await run;
      return res.status(result.status).json(result.body);
    } finally {
      if (key) inflightPayments.delete(key);
    }
  } catch (error) {
    console.error('createPhonePeOrder fatal error:', error.message);
    return res.status(500).json({ success: false, message: 'Failed to create PhonePe order' });
  }
};

// ---------------------------------------------------------------------------
// Post-payment processing
// ---------------------------------------------------------------------------
const processOrderPayment = async (order, phonepeOrderId, req) => {
  try {
    const targetStatus = order.paymentMethod === 'cod' ? 'pending_upfront' : 'completed';

    const claimed = await Order.findOneAndUpdate(
      { _id: order._id, paymentStatus: { $in: ['pending', 'failed', 'processing'] } },
      {
        $set: {
          paymentStatus: targetStatus,
          ...(phonepeOrderId ? { transactionId: String(phonepeOrderId) } : {}),
        },
      },
      { new: true }
    );

    if (!claimed) {
      const current = await Order.findById(order._id);
      console.log(
        `[processOrderPayment] Order ${order.customOrderId} already processed (status: ${current?.paymentStatus})`
      );
      if (current && phonepeOrderId && current.transactionId && String(current.transactionId) !== String(phonepeOrderId)) {
        console.error(
          `[DUPLICATE PAYMENT] Order ${order.customOrderId} was already paid (${current.transactionId}) ` +
            `and PhonePe reports another payment (${phonepeOrderId}). Refund the extra payment.`
        );
      }
      return current || order;
    }

    if (claimed.orderStatus === 'cancelled' && claimed.cancelledBy === 'system') {
      await Order.updateOne(
        { _id: claimed._id },
        { $set: { orderStatus: 'processing', cancelReason: '' }, $unset: { cancelledAt: 1, cancelledBy: 1 } }
      );
      claimed.orderStatus = 'processing';
      claimed.cancelReason = '';
      claimed.cancelledAt = undefined;
      claimed.cancelledBy = undefined;
    }

    // If the slot was freed when the user came back and they then paid late, take it again
    if (!claimed.slotReserved && claimed.address?.city && claimed.scheduledDelivery) {
      try {
        await reserveCitySlot(claimed.address.city, claimed.scheduledDelivery);
        await Order.updateOne({ _id: claimed._id }, { $set: { slotReserved: true } });
      } catch (slotErr) {
        console.warn(`[processOrderPayment] Could not re-claim slot for ${claimed.customOrderId}:`, slotErr.message);
      }
    }

    console.log(`[processOrderPayment] Order ${claimed.customOrderId} marked ${targetStatus}`);

    let seller = null;
    let commission = 0;
    if (claimed.sellerToken) {
      try {
        seller = await Seller.findOne({ sellerToken: claimed.sellerToken });
        if (seller) {
          const commissionRate = 0.30;
          commission = Number(claimed.totalAmount) * commissionRate;
          await commissionController.createCommissionEntry(claimed._id, seller._id, claimed.totalAmount, commissionRate);
          console.log(`[processOrderPayment] Commission entry created for seller: ${seller.businessName}`);
        }
      } catch (err) {
        console.error('[processOrderPayment] Commission error:', err);
      }
    }

    const stockedIds = [];
    for (const item of claimed.items) {
      if (!item.productId) continue;
      try {
        await Product.updateOne(
          { _id: item.productId, stock: { $type: 'number' } },
          { $inc: { stock: -(item.quantity || 1) } }
        );
        stockedIds.push(item.productId);
      } catch (err) {
        console.error(`[processOrderPayment] Stock update error for product ${item.productId}:`, err);
      }
    }
    if (stockedIds.length) {
      try {
        await Product.updateMany({ _id: { $in: stockedIds }, stock: { $lt: 0 } }, { $set: { stock: 0 } });
        await Product.updateMany({ _id: { $in: stockedIds }, stock: { $lte: 0 } }, { $set: { inStock: false } });
      } catch (err) {
        console.error('[processOrderPayment] Stock cleanup error:', err);
      }
    }

    // Notifications: Email + Payment Received WP + Order Confirmation WP
    sendOrderConfirmationEmail(claimed).catch((err) =>
      console.error('[processOrderPayment] Email notification failed:', err.message)
    );
    sendPaymentReceivedWhatsApp(claimed).catch((err) =>
      console.error('[processOrderPayment] Payment received WhatsApp failed:', err.message)
    );
    sendOrderConfirmationWhatsApp(claimed).catch((err) =>
      console.error('[processOrderPayment] WhatsApp notification failed:', err.message)
    );

    try {
      emit('order.created', { order: claimed, req, seller, commission });
    } catch (err) {
      console.error('[processOrderPayment] order.created notification failed:', err.message);
    }

    return claimed;
  } catch (error) {
    console.error('[processOrderPayment] Critical error during payment processing:', error);
    throw error;
  }
};

// ---------------------------------------------------------------------------
// PhonePe Webhook handler
// ---------------------------------------------------------------------------
exports.phonePeWebhook = async (req, res) => {
  console.log('[phonePeWebhook] Received webhook callback');

  try {
    const authHeader = req.headers['authorization'];
    if (!authHeader) {
      console.warn('[phonePeWebhook] Missing Authorization header');
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const webhookUsername = process.env.PHONEPE_WEBHOOK_USERNAME;
    const webhookPassword = process.env.PHONEPE_WEBHOOK_PASSWORD;

    if (!webhookUsername || !webhookPassword) {
      console.error('[phonePeWebhook] Webhook credentials not configured in .env');
      return res.status(500).json({ success: false, message: 'Server configuration error' });
    }

    const expectedHash = crypto
      .createHash('sha256')
      .update(`${webhookUsername}:${webhookPassword}`)
      .digest('hex');

    const given = Buffer.from(String(authHeader).toLowerCase());
    const wanted = Buffer.from(expectedHash.toLowerCase());
    if (given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted)) {
      console.warn('[phonePeWebhook] Invalid Authorization header');
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const { event, payload } = req.body || {};
    console.log('[phonePeWebhook] Event:', event);

    if (!event || !payload) {
      return res.status(400).json({ success: false, message: 'Invalid payload structure' });
    }

    const merchantOrderId = payload.merchantOrderId;
    const phonepeOrderId = payload.orderId || payload.transactionId;

    if (event === 'checkout.order.completed') {
      console.log(`[phonePeWebhook] Processing completed event for order: ${merchantOrderId}`);

      if (payload.state !== 'COMPLETED') {
        console.log(`[phonePeWebhook] Order state is ${payload.state}, ignoring.`);
        return res.status(200).json({ success: true, message: 'Ignored non-completed state' });
      }

      const order = await findOrderByPhonePeIds(merchantOrderId, phonepeOrderId);
      if (!order) {
        console.warn(`[phonePeWebhook] Order not found for ID: ${merchantOrderId} / ${phonepeOrderId}`);
        return res.status(404).json({ success: false, message: 'Order not found' });
      }

      if (!amountMatches(order, payload.amount)) {
        console.error(
          `[PAYMENT AMOUNT MISMATCH] Order ${order.customOrderId}: PhonePe amount ${payload.amount} paise, ` +
            `expected about ${Math.round(Number(order.paymentMethod === 'cod' ? order.upfrontAmount : order.totalAmount) * 100)}. ` +
            'Not marked as paid. Check this payment manually.'
        );
        return res.status(200).json({ success: true, message: 'Amount mismatch recorded' });
      }

      await processOrderPayment(order, phonepeOrderId, req);
      return res.status(200).json({ success: true, message: 'Webhook processed successfully' });
    }

    if (event === 'checkout.order.failed') {
      console.log(`[phonePeWebhook] Payment failed for order: ${merchantOrderId}`);
      const order = await findOrderByPhonePeIds(merchantOrderId, phonepeOrderId);
      if (order) {
        await deleteUnpaidOrderAndReleaseSlot(order._id, 'PhonePe webhook checkout.order.failed');
      }
      return res.status(200).json({ success: true, message: 'Payment failed event received' });
    }

    console.log(`[phonePeWebhook] Unhandled event type: ${event}`);
    return res.status(200).json({ success: true, message: 'Event ignored' });
  } catch (error) {
    console.error('[phonePeWebhook] Error processing webhook:', error);
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

// ---------------------------------------------------------------------------
// Callback (the frontend asks us to verify a payment)
// ---------------------------------------------------------------------------
exports.phonePeCallback = async (req, res) => {
  try {
    const { merchantOrderId, orderId } = req.body || {};
    console.log('PhonePe callback received:', req.body);

    if (!merchantOrderId && !orderId) {
      return res.status(400).json({
        success: false,
        message: 'Invalid callback data: merchantOrderId or orderId required',
      });
    }

    const existingOrder = await findOrderByPhonePeIds(merchantOrderId, orderId);
    const idToVerify = existingOrder?.phonepeMerchantOrderId || merchantOrderId || orderId;

    try {
      const response = await callPhonePe({
        method: 'get',
        url: `${pgBase()}/checkout/v2/order/${encodeURIComponent(idToVerify)}/status`,
      });

      console.log('PhonePe verification response:', response.data);

      const order =
        existingOrder ||
        (await findOrderByPhonePeIds(merchantOrderId, orderId, response.data?.merchantOrderId, response.data?.orderId));

      if (response.data && response.data.state === 'COMPLETED') {
        if (!order) {
          console.warn('Order not found during callback verification');
          return res.status(404).json({ success: false, message: 'Order not found' });
        }

        if (!amountMatches(order, response.data.amount)) {
          console.error(`[PAYMENT AMOUNT MISMATCH] Order ${order.customOrderId} (callback). Not marked as paid.`);
          return res.status(409).json({ success: false, message: 'Payment amount did not match. Our team will review it.' });
        }

        const updatedOrder = await processOrderPayment(order, response.data.orderId || orderId, req);
        return res.json({
          success: true,
          message: 'Payment completed successfully',
          orderId: updatedOrder._id,
          status: 'COMPLETED',
          order: updatedOrder,
        });
      }

      if (response.data?.state === 'FAILED' && order) {
        await deleteUnpaidOrderAndReleaseSlot(order._id, 'PhonePe callback FAILED');
      }

      return res.json({
        success: false,
        message: `Payment status: ${response.data?.state || 'Unknown'}`,
        status: response.data?.state,
      });
    } catch (verifError) {
      console.error('PhonePe verification error:', verifError.response?.data || verifError.message);
      return res.status(500).json({ success: false, message: 'Verification failed' });
    }
  } catch (error) {
    console.error('PhonePe callback error:', error);
    return res.status(500).json({ success: false, message: 'Internal error' });
  }
};

// ---------------------------------------------------------------------------
// Status (the /payment/status page and Checkout popup poll this)
// ---------------------------------------------------------------------------
exports.getPhonePeStatus = async (req, res) => {
  try {
    const { orderId } = req.params;
    if (!orderId) {
      return res.status(400).json({ success: false, message: 'orderId is required' });
    }

    console.log(`Checking PhonePe status for orderId: ${orderId}`);

    const order = await findOrderByPhonePeIds(orderId);

    if (order && ['completed', 'pending_upfront'].includes(order.paymentStatus)) {
      return res.json({
        success: true,
        status: 'COMPLETED',
        paymentStatus: order.paymentStatus,
        order,
        message: 'Payment completed',
      });
    }

    const phonepeLookupId = order?.phonepeMerchantOrderId || orderId;

    const response = await callPhonePe({
      method: 'get',
      url: `${pgBase()}/checkout/v2/order/${encodeURIComponent(phonepeLookupId)}/status`,
    });

    console.log('PhonePe status response:', response.data);

    const state = response.data?.state;
    const matchedOrder =
      order || (await findOrderByPhonePeIds(orderId, response.data?.merchantOrderId, response.data?.orderId));

    if (state === 'COMPLETED') {
      let finalizedOrder = matchedOrder;
      if (matchedOrder && amountMatches(matchedOrder, response.data.amount)) {
        finalizedOrder = await processOrderPayment(matchedOrder, response.data.orderId || orderId, req);
      } else if (matchedOrder) {
        console.error(`[PAYMENT AMOUNT MISMATCH] Order ${matchedOrder.customOrderId} (status check). Not marked as paid.`);
      }

      return res.json({
        success: true,
        status: 'COMPLETED',
        data: response.data,
        paymentStatus: finalizedOrder?.paymentStatus || 'completed',
        order: finalizedOrder,
        message: 'Payment completed',
      });
    }

    if (state === 'FAILED' && matchedOrder) {
      await deleteUnpaidOrderAndReleaseSlot(matchedOrder._id, 'PhonePe status check FAILED');
    }

    return res.json({
      success: false,
      status: state || 'PENDING',
      data: response.data,
      paymentStatus: state === 'FAILED' ? 'failed' : (matchedOrder?.paymentStatus || 'pending'),
      order: state === 'FAILED' ? null : matchedOrder,
      message: state || 'Unknown',
    });
  } catch (error) {
    console.error('PhonePe status check error:', error.response?.data || error.message);
    return res.status(500).json({ success: false, message: 'Failed to check status' });
  }
};

// ---------------------------------------------------------------------------
// User pressed Back / closed the PhonePe page: free the slot (safely)
// POST /api/orders/:id/online-failed   (:id = merchantOrderId "MT..." or Mongo _id)
// ---------------------------------------------------------------------------
exports.abandonOnlinePayment = async (req, res) => {
  try {
    const order = await findOrderByPhonePeIds(req.params.id);
    if (!order) return res.json({ success: true, message: 'Order already removed.' });

    if (['completed', 'pending_upfront'].includes(order.paymentStatus)) {
      return res.json({ success: true, paid: true });
    }
    if (!['phonepe', 'online'].includes(String(order.paymentMethod || '').toLowerCase())) {
      return res.status(400).json({ success: false, message: 'Not an online payment order.' });
    }

    const found = await lookupPhonePeState(order);

    if (found?.state === 'COMPLETED' && amountMatches(order, found.amount)) {
      await processOrderPayment(order, found.orderId, req);
      return res.json({ success: true, paid: true });
    }
    if (found?.state === 'FAILED') {
      await deleteUnpaidOrderAndReleaseSlot(order._id, 'User returned, payment FAILED');
      return res.json({ success: true, cleaned: true });
    }

    // PENDING / unknown: free the slot but keep the draft in case a late payment lands.
    // processOrderPayment re-reserves the slot if that happens.
    await releaseSlotHold(order);
    return res.json({ success: true, released: true });
  } catch (err) {
    console.error('abandonOnlinePayment error:', err);
    return res.status(500).json({ success: false, message: 'Could not release the slot.' });
  }
};

// ---------------------------------------------------------------------------
// Safe expiry job: checks PhonePe before deleting anything.
// Schedule every ~5 minutes (see server.js snippet).
// ---------------------------------------------------------------------------
exports.expireAbandonedOnlineOrders = async (maxAgeMinutes = 25) => {
  try {
    const cutoff = new Date(Date.now() - maxAgeMinutes * 60 * 1000);
    const abandoned = await Order.find({
      paymentMethod: { $in: ['phonepe', 'online'] },
      paymentStatus: { $in: ['pending', 'processing', 'failed'] },
      createdAt: { $lt: cutoff },
    }).limit(50);

    for (const order of abandoned) {
      const found = await lookupPhonePeState(order);
      if (found === null) continue; // cannot verify, try again next run
      if (found.state === 'COMPLETED' && amountMatches(order, found.amount)) {
        await processOrderPayment(order, found.orderId);
        continue;
      }
      await deleteUnpaidOrderAndReleaseSlot(order._id, 'Expired abandoned online payment');
    }
  } catch (err) {
    console.error('[Cleanup] Error expiring abandoned online orders:', err.message);
  }
};

// ---------------------------------------------------------------------------
// ADMIN: verify an order's payment with PhonePe and update its status
// ---------------------------------------------------------------------------
exports.adminVerifyPhonePe = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found.' });
    }

    const ids = [
      ...new Set(
        [
          order.phonepeMerchantOrderId,
          ...[...(order.phonepeMerchantOrderIds || [])].reverse(),
          order.transactionId,
        ]
          .filter(Boolean)
          .map(String)
      ),
    ];

    if (!ids.length) {
      return res.status(400).json({ success: false, message: 'This order has no PhonePe payment attempt.' });
    }

    let found = null;
    for (const id of ids) {
      try {
        const r = await callPhonePe({
          method: 'get',
          url: `${pgBase()}/checkout/v2/order/${encodeURIComponent(id)}/status`,
        });
        if (r?.data?.state === 'COMPLETED') {
          found = r.data;
          break;
        }
        if (!found) found = r?.data;
      } catch (e) {
        console.error('[adminVerifyPhonePe] status error for', id, e.response?.data || e.message);
      }
    }

    if (!found) {
      return res.status(502).json({ success: false, message: 'Could not reach PhonePe. Try again.' });
    }

    if (found.state === 'COMPLETED') {
      if (!amountMatches(order, found.amount)) {
        return res.status(409).json({
          success: false,
          message: 'PhonePe amount does not match this order. Please check it manually.',
        });
      }
      await processOrderPayment(order, found.orderId, req);

      await Order.updateOne(
        { _id: order._id },
        {
          $push: {
            history: {
              action: 'payment_verified_phonepe',
              by: 'admin',
              note: `PhonePe state: ${found.state}`,
            },
          },
        }
      );

      const fresh = await Order.findById(order._id);
      return res.json({
        success: true,
        state: found.state,
        paymentStatus: fresh.paymentStatus,
        order: fresh,
      });
    }

    if (found.state === 'FAILED') {
      await deleteUnpaidOrderAndReleaseSlot(order._id, 'Admin verify confirmed FAILED');
      return res.json({
        success: true,
        state: 'FAILED',
        paymentStatus: 'failed',
        deleted: true,
        message: 'Payment had failed; unpaid draft order removed and slot released.',
      });
    }

    return res.json({
      success: true,
      state: found.state,
      paymentStatus: order.paymentStatus,
      order,
    });
  } catch (error) {
    console.error('adminVerifyPhonePe error:', error);
    return res.status(500).json({ success: false, message: 'Failed to verify payment.' });
  }
};

// ---------------------------------------------------------------------------
// Refunds
// ---------------------------------------------------------------------------
exports.refundPayment = async (req, res) => {
  try {
    const { merchantRefundId, originalMerchantOrderId, amount } = req.body || {};

    if (!merchantRefundId || !originalMerchantOrderId || !amount) {
      return res.status(400).json({ success: false, message: 'Refund details are required' });
    }

    const response = await callPhonePe({
      method: 'post',
      url: `${pgBase()}/payments/v2/refund`,
      data: {
        merchantRefundId,
        originalMerchantOrderId,
        amount: Math.round(Number(amount) * 100),
      },
    });

    if (response.data && response.data.success) {
      return res.json({ success: true, data: response.data.data });
    }
    return res.status(400).json({
      success: false,
      message: response.data?.message || 'Failed to process refund',
    });
  } catch (error) {
    console.error('PhonePe refund error:', error.response?.data || error.message);
    return res.status(500).json({ success: false, message: 'Failed to process refund' });
  }
};

exports.getRefundStatus = async (req, res) => {
  try {
    const { merchantRefundId } = req.params;

    if (!merchantRefundId) {
      return res.status(400).json({ success: false, message: 'Refund ID is required' });
    }

    const response = await callPhonePe({
      method: 'get',
      url: `${pgBase()}/payments/v2/refund/${encodeURIComponent(merchantRefundId)}/status`,
    });

    if (response.data && response.data.success) {
      return res.json({ success: true, data: response.data.data });
    }
    return res.status(400).json({
      success: false,
      message: response.data?.message || 'Failed to get refund status',
    });
  } catch (error) {
    console.error('PhonePe refund status error:', error.response?.data || error.message);
    return res.status(500).json({ success: false, message: 'Failed to check refund status' });
  }
};