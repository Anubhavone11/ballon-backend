const Order = require('../models/Order');
const Counter = require('../models/Counter');
const Seller = require('../models/Seller');
const Product = require('../models/Product');
const City = require('../models/City');
const commissionController = require('./commissionController');
const { emit } = require('../notifications'); // notification system
const validateSchedule = require('../utils/validateSchedule');
const { reserveCitySlot, releaseCitySlot } = require('../utils/slotManager');
const nodemailer = require('nodemailer');
const axios = require('axios');
const fs = require('fs').promises;
const path = require('path');
const ordersJsonPath = path.join(__dirname, '../data/orders.json');
const OrderAssignment = require('../models/OrderAssignment');

// Utility function to format scheduled delivery time.
// Always IST, whatever timezone the server runs in.
const formatScheduledDelivery = (scheduledDelivery) => {
  if (!scheduledDelivery) return null;

  const deliveryDate = new Date(scheduledDelivery);
  if (isNaN(deliveryDate.getTime())) return null;

  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(deliveryDate);
  const g = (t) => parts.find((p) => p.type === t).value;

  return {
    date: `${g('year')}-${g('month')}-${g('day')}`, // YYYY-MM-DD in IST
    time: `${g('hour')}:${g('minute')}`,             // HH:MM in IST
    formatted: deliveryDate.toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }),
    timestamp: deliveryDate.getTime(),
  };
};

// Format delivery date/time consistently in IST for WhatsApp templates
const formatIstDeliveryText = (scheduledDelivery) => {
  if (!scheduledDelivery) return 'your scheduled date';
  const d = new Date(scheduledDelivery);
  if (isNaN(d.getTime())) return 'your scheduled date';
  return d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'short',
  });
};

// Check if a given Date falls on today's calendar date in IST
const isTodayInIST = (dateInput) => {
  if (!dateInput) return false;
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) return false;
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }); // YYYY-MM-DD
  return fmt.format(d) === fmt.format(new Date());
};

// Normalize phone to country code + number without '+' or symbols
const normalizePhone = (rawPhone) => {
  const clean = String(rawPhone || '').replace(/\D/g, '');
  return clean.length === 10 ? `91${clean}` : clean;
};

// Setup nodemailer transporter
const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS,
  },
});

// Delete an order
const deleteOrder = async (req, res) => {
  try {
    const { id } = req.params;
    const deletedOrder = await Order.findByIdAndDelete(id);

    if (!deletedOrder) {
      return res.status(404).json({ success: false, message: 'Order not found.' });
    }

    // Release reserved slot if this active order held one
    if (
      deletedOrder.slotReserved &&
      deletedOrder.orderStatus !== 'cancelled' &&
      deletedOrder.address?.city &&
      deletedOrder.scheduledDelivery
    ) {
      await releaseCitySlot(deletedOrder.address.city, deletedOrder.scheduledDelivery);
    }

    // Remove vendor assignments for this order (also frees the vendor's time window)
    try {
      const r = await OrderAssignment.deleteMany({ order: deletedOrder._id });
      if (r.deletedCount) console.log(`[Order] Removed ${r.deletedCount} assignment(s) for deleted order ${id}`);
    } catch (assignErr) {
      console.error('Failed to remove assignments after order delete:', assignErr);
    }

    // Keep orders.json backup in sync
    try {
      const data = await fs.readFile(ordersJsonPath, 'utf8');
      let orders = JSON.parse(data);
      if (Array.isArray(orders)) {
        orders = orders.filter((o) => o._id?.toString() !== id);
        await fs.writeFile(ordersJsonPath, JSON.stringify(orders, null, 2));
      }
    } catch (jsonErr) {
      console.error('Failed to update orders.json after delete:', jsonErr);
    }

    return res.status(200).json({
      success: true,
      message: 'Order deleted successfully.',
      order: deletedOrder,
    });
  } catch (error) {
    console.error('Error deleting order:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to delete order.',
      error: error.message,
    });
  }
};

// Clean up an unpaid online order when PhonePe payment fails or user cancels popup.
// Safe: refuses to touch any order whose paymentStatus is 'completed' or 'pending_upfront'.
const cleanupFailedOnlineOrder = async (req, res) => {
  try {
    const { id } = req.params;
    if (!OBJECT_ID_RE.test(id)) {
      return res.status(400).json({ success: false, message: 'Invalid order id.' });
    }

    const order = await Order.findById(id);
    if (!order) {
      return res.status(200).json({ success: true, message: 'Order already removed.' });
    }

    const isOnline = ['phonepe', 'online'].includes(String(order.paymentMethod || '').toLowerCase());
    if (!isOnline) {
      return res.status(400).json({ success: false, message: 'Not an online payment order.' });
    }

    // Never delete or modify an order that has already been paid
    if (['completed', 'pending_upfront'].includes(order.paymentStatus)) {
      return res.status(200).json({ success: true, paid: true, message: 'Order is already paid.' });
    }

    // Release reserved city slot if held
    if (order.slotReserved && order.address?.city && order.scheduledDelivery) {
      await releaseCitySlot(order.address.city, order.scheduledDelivery).catch((err) =>
        console.error('[OnlineFail] Failed to release city slot:', err.message)
      );
    }

    // Remove the unconfirmed draft order so failed payments don't create ghost orders
    await Order.findByIdAndDelete(id);

    // Keep orders.json backup in sync if present
    try {
      const data = await fs.readFile(ordersJsonPath, 'utf8');
      let orders = JSON.parse(data);
      if (Array.isArray(orders)) {
        orders = orders.filter((o) => o._id?.toString() !== id);
        await fs.writeFile(ordersJsonPath, JSON.stringify(orders, null, 2));
      }
    } catch (_) {
      // Ignore if orders.json doesn't exist or doesn't contain draft
    }

    console.log(`[OnlineFail] Cleaned up unpaid online draft order #${order.customOrderId || id}`);
    return res.status(200).json({
      success: true,
      cleaned: true,
      message: 'Unpaid online order removed.',
    });
  } catch (error) {
    console.error('Error cleaning up failed online order:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to clean up unpaid order.',
      error: error.message,
    });
  }
};

// Run on a timer (e.g., every 10 mins) to free slots from users who closed browser mid-payment
const expireAbandonedOnlineOrders = async (maxAgeMinutes = 20) => {
  try {
    const cutoff = new Date(Date.now() - maxAgeMinutes * 60 * 1000);
    const abandoned = await Order.find({
      paymentMethod: { $in: ['phonepe', 'online'] },
      paymentStatus: { $in: ['pending', 'processing', 'failed'] },
      createdAt: { $lt: cutoff },
    });

    for (const order of abandoned) {
      if (order.slotReserved && order.address?.city && order.scheduledDelivery) {
        await releaseCitySlot(order.address.city, order.scheduledDelivery).catch(() => {});
      }
      await Order.findByIdAndDelete(order._id);
      console.log(`[Cleanup] Expired abandoned online order #${order.customOrderId || order._id}`);
    }
  } catch (err) {
    console.error('[Cleanup] Error expiring abandoned online orders:', err.message);
  }
};

// Payment status labels shared by WhatsApp (and mirrored in the email)
// NOTE: "pending_upfront" means the upfront part HAS been paid.
const WHATSAPP_PAYMENT_LABELS = {
  completed: 'Paid',
  pending_upfront: 'Upfront Paid',
  pending: 'Pending',
  failed: 'Failed',
  refund_pending: 'Refund Due',
  refunded: 'Refunded',
};

// Generic Meta WhatsApp template sender for order lifecycle events
const sendOrderTemplateWhatsApp = async (order, templateName, bodyParams) => {
  let payload = null;

  try {
    if (!process.env.WA_PHONE_NUMBER_ID || !process.env.WA_ACCESS_TOKEN) {
      console.error(
        `[WhatsApp] Skipping "${templateName}" for #${order?.customOrderId}: ` +
          `WA_PHONE_NUMBER_ID or WA_ACCESS_TOKEN is not set in the environment.`
      );
      return false;
    }

    if (!order?.phone) {
      console.warn(
        `[WhatsApp] Skipping "${templateName}" for #${order?.customOrderId}: ` +
          `No phone number on the order.`
      );
      return false;
    }

    const recipientPhone = normalizePhone(order.phone);
    if (recipientPhone.length < 11 || recipientPhone.length > 13) {
      console.warn(
        `[WhatsApp] "${templateName}" for #${order.customOrderId}: normalized phone ` +
          `"${recipientPhone}" has an unexpected length — message will likely fail silently on Meta's side.`
      );
    }

    payload = {
      messaging_product: 'whatsapp',
      to: recipientPhone,
      type: 'template',
      template: {
        name: templateName,
        language: { code: 'en' },
        components: [
          {
            type: 'body',
            parameters: bodyParams.map((val) => ({ type: 'text', text: String(val) })),
          },
        ],
      },
    };

    const response = await axios.post(
      `https://graph.facebook.com/v23.0/${process.env.WA_PHONE_NUMBER_ID}/messages`,
      payload,
      {
        headers: {
          Authorization: `Bearer ${process.env.WA_ACCESS_TOKEN}`,
          'Content-Type': 'application/json',
        },
      }
    );

    console.log(
      `[WhatsApp] Sent "${templateName}" for #${order.customOrderId}:`,
      response.data?.messages?.[0]?.id
    );
    return true;
  } catch (err) {
    console.error(
      `[WhatsApp] Failed "${templateName}" for #${order?.customOrderId}:`,
      JSON.stringify(err.response?.data || { message: err.message }, null, 2)
    );
    if (payload) {
      console.error('[WhatsApp] Payload that failed:', JSON.stringify(payload, null, 2));
    }
    return false;
  }
};

// Trigger 1: Payment done -> decoryy_payment_received
// Template: Hi {{1}}, we have received your payment of ₹{{2}} for Decoryy order #{{3}}. Your decoration slot for {{4}} is locked in!
const sendPaymentReceivedWhatsApp = async (order) => {
  const paidAmount =
    order.paymentMethod === 'cod' && Number(order.upfrontAmount) > 0
      ? Number(order.upfrontAmount)
      : Number(order.totalAmount || 0);

  return sendOrderTemplateWhatsApp(order, 'decoryy_payment_received', [
    order.customerName || 'Customer',
    paidAmount.toFixed(2),
    order.customOrderId,
    formatIstDeliveryText(order.scheduledDelivery),
  ]);
};

// Trigger 2: Send Order Confirmation via WhatsApp Cloud API (6 details)
const sendOrderConfirmationWhatsApp = async (order) => {
  const deliveryText = order.scheduledDelivery
    ? formatIstDeliveryText(order.scheduledDelivery)
    : 'Standard Delivery';

  const addr = order.address || {};
  const street = addr.street || '';
  const city = addr.city ? `, ${addr.city}` : '';
  const pincode = addr.pincode ? ` - ${addr.pincode}` : '';
  const fullAddress = `${street}${city}${pincode}`.trim() || 'Address on file';

  const paymentLabel =
    WHATSAPP_PAYMENT_LABELS[order.paymentStatus] || order.paymentStatus || 'Pending';

  return sendOrderTemplateWhatsApp(order, 'decoryy_order_confirmation', [
    order.customerName || 'Customer',          // {{1}}
    String(order.customOrderId),               // {{2}}
    Number(order.totalAmount || 0).toFixed(2), // {{3}}
    paymentLabel,                              // {{4}}
    deliveryText,                              // {{5}}
    fullAddress,                               // {{6}}
  ]);
};

// Trigger 3: Order confirmed & event is today -> decoryy_event_day_reminder
// Template: Hi {{1}}, today is the big day! 🎉 Reminder: Your Decoryy decoration setup (#{{2}}) is scheduled for {{3}}.
const sendEventDayReminderWhatsApp = async (order) => {
  return sendOrderTemplateWhatsApp(order, 'decoryy_event_day_reminder', [
    order.customerName || 'Customer',
    order.customOrderId,
    formatIstDeliveryText(order.scheduledDelivery),
  ]);
};

// Send Order Status Update via WhatsApp Cloud API
const sendOrderStatusWhatsApp = async (order) => {
  const formattedStatus = String(order.orderStatus || 'updated')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (char) => char.toUpperCase());

  return sendOrderTemplateWhatsApp(order, 'decoryy_order_status', [
    order.customerName || 'Customer', // {{1}}
    String(order.customOrderId),      // {{2}}
    formattedStatus,                  // {{3}}
  ]);
};

// Scheduled job: Finds all confirmed orders scheduled for today (IST) that haven't received a reminder yet
const sendTodaysEventReminders = async () => {
  try {
    const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const startOfDayIST = new Date(`${todayStr}T00:00:00.000+05:30`);
    const endOfDayIST = new Date(`${todayStr}T23:59:59.999+05:30`);

    const dueOrders = await Order.find({
      orderStatus: 'confirmed',
      eventDayReminderSent: { $ne: true },
      scheduledDelivery: { $gte: startOfDayIST, $lte: endOfDayIST },
    });

    for (const order of dueOrders) {
      const claimed = await Order.findOneAndUpdate(
        { _id: order._id, eventDayReminderSent: { $ne: true } },
        { $set: { eventDayReminderSent: true } },
        { new: true }
      );
      if (!claimed) continue;

      const sent = await sendEventDayReminderWhatsApp(claimed);
      if (!sent) {
        await Order.updateOne({ _id: claimed._id }, { $set: { eventDayReminderSent: false } });
      }
    }
  } catch (err) {
    console.error('[EventReminder] Error sending today event reminders:', err.message);
  }
};

// ---------- Multi-item helpers ----------
const MAX_LINE_ITEMS = 20;   // different packages in one order
const MAX_QTY_PER_ITEM = 10; // quantity of one package
const OBJECT_ID_RE = /^[a-f\d]{24}$/i;

const ENFORCE_DB_PRICES = true;

const getEffectiveProductPrice = (product, cityIdStr) => {
  if (cityIdStr && Array.isArray(product.cityPrices) && product.cityPrices.length > 0) {
    const cityOverride = product.cityPrices.find(
      (cp) => cp && cp.city && String(cp.city) === cityIdStr
    );
    if (cityOverride && Number.isFinite(Number(cityOverride.price))) {
      return Number(cityOverride.price);
    }
  }
  return Number(product.price);
};

const sanitizeItems = (rawItems) => {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return { error: 'Items array is required and must not be empty.' };
  }

  const merged = new Map();
  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i] || {};
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const price = Number(item.price);
    const quantity = Number(item.quantity);

    if (!name || !Number.isFinite(price) || price < 0 || !Number.isInteger(quantity) || quantity < 1) {
      return {
        error: `Item ${i + 1} is invalid (needs a name, a price and a whole-number quantity of at least 1).`,
      };
    }

    const productId = item.productId ? String(item.productId) : null;
    if (productId && !OBJECT_ID_RE.test(productId)) {
      return { error: `Item ${i + 1} has an invalid product id.` };
    }

    const key = productId || `name:${name}`;
    const existing = merged.get(key);
    if (existing) {
      existing.quantity += quantity;
    } else {
      merged.set(key, { productId, name, price, quantity, image: item.image || '' });
    }
  }

  const list = [...merged.values()];
  if (list.length > MAX_LINE_ITEMS) {
    return { error: `You can book up to ${MAX_LINE_ITEMS} different packages in one order.` };
  }
  if (list.some((i) => i.quantity > MAX_QTY_PER_ITEM)) {
    return { error: `You can book up to ${MAX_QTY_PER_ITEM} of the same package in one order.` };
  }
  return { items: list };
};

const checkAvailability = async (items, cityName = '') => {
  const ids = items.filter((i) => i.productId).map((i) => i.productId);
  if (!ids.length) return { ok: true, products: new Map() };

  const cleanCityName = String(cityName || '').trim();
  const [products, cityDoc] = await Promise.all([
    Product.find({ _id: { $in: ids } })
      .select('name price stock inStock isActive cities cityPrices')
      .lean(),
    cleanCityName
      ? City.findOne({ name: new RegExp(`^${cleanCityName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') })
          .select('_id name')
          .lean()
      : Promise.resolve(null),
  ]);

  const cityIdStr = cityDoc ? String(cityDoc._id) : null;
  const byId = new Map(products.map((p) => [String(p._id), p]));

  for (const item of items) {
    if (!item.productId) continue;
    const p = byId.get(item.productId);

    if (!p || p.isActive === false) {
      return {
        ok: false,
        status: 409,
        message: `"${item.name}" is no longer available. Please remove it and try again.`,
      };
    }
    if (cityIdStr && Array.isArray(p.cities) && p.cities.length > 0) {
      const availableInCity = p.cities.some((cId) => String(cId) === cityIdStr);
      if (!availableInCity) {
        return {
          ok: false,
          status: 409,
          message: `"${item.name}" is not available in ${cityDoc.name}. Please remove it and try again.`,
        };
      }
    }
    if (p.inStock === false || p.stock === 0) {
      return { ok: false, status: 409, message: `"${item.name}" is fully booked right now.` };
    }
    if (typeof p.stock === 'number' && p.stock < item.quantity) {
      return {
        ok: false,
        status: 409,
        message: `Only ${p.stock} of "${item.name}" ${p.stock === 1 ? 'is' : 'are'} available.`,
      };
    }

    const expectedPrice = getEffectiveProductPrice(p, cityIdStr);
    if (Number.isFinite(expectedPrice) && Math.abs(expectedPrice - item.price) > 0.5) {
      console.warn(
        `[Order] Price mismatch for ${item.productId} (city=${cleanCityName || 'default'}): client=${item.price} db=${expectedPrice}`
      );
      if (ENFORCE_DB_PRICES) {
        return {
          ok: false,
          status: 409,
          message: `The price of "${item.name}" has changed. Please refresh and try again.`,
        };
      }
    }
  }
  return { ok: true, products: byId };
};

const releaseStock = async (reserved) => {
  await Promise.all(
    reserved.map(({ id, qty }) =>
      Product.updateOne({ _id: id }, { $inc: { stock: qty } }).catch((err) =>
        console.error(`[Order] Failed to release stock for ${id}:`, err.message)
      )
    )
  );
};

const reserveStock = async (items, productMap) => {
  const reserved = [];

  for (const item of items) {
    if (!item.productId) continue;
    const p = productMap.get(item.productId);
    if (!p || typeof p.stock !== 'number') continue;

    const r = await Product.updateOne(
      { _id: item.productId, stock: { $gte: item.quantity } },
      { $inc: { stock: -item.quantity } }
    );
    const changed = (r.modifiedCount ?? r.nModified ?? 0) === 1;

    if (!changed) {
      await releaseStock(reserved);
      return { ok: false, message: `"${item.name}" was just booked by someone else. Please try again.` };
    }
    reserved.push({ id: item.productId, qty: item.quantity });
  }

  if (reserved.length) {
    await Product.updateMany(
      { _id: { $in: reserved.map((r) => r.id) }, stock: { $lte: 0 } },
      { $set: { inStock: false } }
    );
  }
  return { ok: true, reserved };
};

// ---------- Create a new order (single or multiple items) ----------
const createOrder = async (req, res) => {
  try {
    console.log('=== ORDER CREATION REQUEST ===');
    console.log('Payload:', JSON.stringify(req.body, null, 2));

    let {
      customerName,
      email,
      phone,
      address,
      items,
      totalAmount,
      paymentMethod,
      paymentStatus,
      upfrontAmount,
      remainingAmount,
      shippingCost,
      codExtraCharge,
      finalTotal,
      sellerToken,
      transactionId,
      couponCode,
      scheduledDelivery,
      addOns,
      idempotencyKey,
    } = req.body;

    if (!paymentStatus) {
      paymentStatus = paymentMethod === 'cod' ? 'pending_upfront' : 'pending';
    }

    const requiredFields = {
      customerName,
      phone,
      address,
      items,
      totalAmount,
      paymentMethod,
      paymentStatus,
    };
    const missingFields = Object.keys(requiredFields).filter((field) => !requiredFields[field]);
    if (missingFields.length > 0) {
      return res.status(400).json({
        success: false,
        message: `Missing required fields: ${missingFields.join(', ')}`,
      });
    }

    email = email ? String(email).trim() : '';

    if (!Number.isFinite(Number(totalAmount)) || Number(totalAmount) < 0) {
      return res.status(400).json({ success: false, message: 'Invalid total amount.' });
    }

    const idemKey =
      typeof idempotencyKey === 'string' && idempotencyKey.length >= 8 && idempotencyKey.length <= 100
        ? idempotencyKey
        : null;

    const respondExisting = (existing) =>
      res.status(200).json({
        success: true,
        duplicate: true,
        message: 'Order already created.',
        order: {
          ...existing.toObject(),
          scheduledDeliveryFormatted: formatScheduledDelivery(existing.scheduledDelivery),
        },
      });

    if (idemKey) {
      const existing = await Order.findOne({ idempotencyKey: idemKey });
      if (existing) return respondExisting(existing);
    }

    const sanitized = sanitizeItems(items);
    if (sanitized.error) {
      return res.status(400).json({ success: false, message: sanitized.error });
    }
    const cleanedItems = sanitized.items;

    let cleanedAddOns = [];
    if (Array.isArray(addOns)) {
      cleanedAddOns = addOns
        .filter((a) => a && a.name)
        .map((addon) => ({
          name: String(addon.name),
          price: Math.max(0, Number(addon.price || 0)),
          quantity: Math.max(1, parseInt(addon.quantity, 10) || 1),
          image: addon.image || '',
        }));
    }

    let processedScheduledDelivery = null;
    if (scheduledDelivery) {
      const scheduleError = validateSchedule(scheduledDelivery);
      if (scheduleError) {
        return res.status(400).json({ success: false, message: scheduleError });
      }
      processedScheduledDelivery = new Date(scheduledDelivery);
    }

    const availability = await checkAvailability(cleanedItems, address?.city);
    if (!availability.ok) {
      return res.status(availability.status || 409).json({ success: false, message: availability.message });
    }

    let customOrderId;
    try {
      const orderNumber = await Counter.getNextSequence('order');
      customOrderId = `decorationcelebration${orderNumber}`;
    } catch (counterErr) {
      console.warn('Counter sequence error, using timestamp fallback:', counterErr.message);
      customOrderId = `decorationcelebration${Date.now()}`;
    }

    const newOrder = new Order({
      customOrderId,
      customerName,
      email,
      phone,
      address,
      items: cleanedItems,
      addOns: cleanedAddOns,
      totalAmount: Number(totalAmount),
      shippingCost: Number(shippingCost) || 0,
      codExtraCharge: Number(codExtraCharge) || 0,
      finalTotal: Number(finalTotal) || Number(totalAmount),
      paymentMethod,
      paymentStatus,
      upfrontAmount: upfrontAmount ? Number(upfrontAmount) : 0,
      remainingAmount: remainingAmount ? Number(remainingAmount) : 0,
      sellerToken: sellerToken || undefined,
      transactionId: transactionId || undefined,
      couponCode: couponCode || undefined,
      scheduledDelivery: processedScheduledDelivery,
      idempotencyKey: idemKey || undefined,
    });

    await newOrder.validate();

    let reservedSlot = null;
    if (processedScheduledDelivery && address?.city) {
      try {
        reservedSlot = await reserveCitySlot(address.city, processedScheduledDelivery);
        newOrder.slotReserved = true;
      } catch (slotErr) {
        return res.status(slotErr.status || 409).json({
          success: false,
          code: slotErr.code,
          message: slotErr.message,
        });
      }
    }

    const stock = await reserveStock(cleanedItems, availability.products);
    if (!stock.ok) {
      if (reservedSlot) await releaseCitySlot(reservedSlot.city, processedScheduledDelivery);
      return res.status(409).json({ success: false, message: stock.message });
    }

    let savedOrder;
    try {
      savedOrder = await newOrder.save();
    } catch (saveErr) {
      await releaseStock(stock.reserved);
      if (reservedSlot) await releaseCitySlot(reservedSlot.city, processedScheduledDelivery);
      if (idemKey && saveErr && saveErr.code === 11000) {
        const existing = await Order.findOne({ idempotencyKey: idemKey });
        if (existing) return respondExisting(existing);
      }
      throw saveErr;
    }

    console.log(
      `[Order] Saved #${savedOrder.customOrderId} with ${savedOrder.items.length} package(s), ` +
        `phone on saved doc: "${savedOrder.phone}"`
    );

    let commission = 0;
    let seller = null;
    if (sellerToken) {
      seller = await Seller.findOne({ sellerToken });
      if (seller) {
        commission = Number(totalAmount) * 0.30;
        try {
          await commissionController.createCommissionEntry(
            savedOrder._id,
            seller._id,
            Number(totalAmount),
            0.30
          );
          console.log(`Commission entry created for seller ${seller.businessName}: ₹${commission}`);
        } catch (commissionError) {
          console.error('Failed to create commission entry:', commissionError);
        }
      }
    }

    // Non-blocking background operations
    appendOrderToJson(savedOrder).catch((err) => console.error('JSON backup failed:', err));
    sendOrderConfirmationEmail(savedOrder).catch((err) => console.error('Email notification failed:', err));
    sendOrderConfirmationWhatsApp(savedOrder).catch((err) => console.error('WhatsApp notification failed:', err));

    emit('order.created', { order: savedOrder, req, seller, commission });

    const orderResponse = {
      ...savedOrder.toObject(),
      scheduledDeliveryFormatted: formatScheduledDelivery(savedOrder.scheduledDelivery),
    };

    return res.status(201).json({
      success: true,
      message: 'Order created successfully!',
      order: orderResponse,
      commission: seller ? { amount: commission, sellerName: seller.businessName } : null,
    });
  } catch (error) {
    console.error('Error creating order:', error);
    return res.status(error.name === 'ValidationError' ? 400 : 500).json({
      success: false,
      message: error.message || 'Failed to create order.',
      error: error.message,
    });
  }
};

// ---------- Update Order Status / Payment Status / Payment Method (Admin / System) ----------
const ORDER_STATUS_VALUES = ['processing', 'confirmed', 'manufacturing', 'shipped', 'delivered', 'cancelled'];
const PAYMENT_STATUS_VALUES = ['pending', 'pending_upfront', 'completed', 'failed', 'refund_pending', 'refunded'];
const PAYMENT_METHOD_VALUES = ['cod', 'online', 'phonepe', 'UPI', 'Cash', 'Other'];

const updateOrderStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { orderStatus, paymentStatus, paymentMethod } = req.body;

    if (!OBJECT_ID_RE.test(id)) {
      return res.status(400).json({ success: false, message: 'Invalid order id.' });
    }
    if (!orderStatus && !paymentStatus && !paymentMethod) {
      return res.status(400).json({
        success: false,
        message: 'Provide orderStatus, paymentStatus or paymentMethod to update.',
      });
    }
    if (orderStatus && !ORDER_STATUS_VALUES.includes(orderStatus)) {
      return res.status(400).json({ success: false, message: `Invalid order status: ${JSON.stringify(orderStatus)}.` });
    }
    if (orderStatus === 'cancelled') {
      return res.status(400).json({ success: false, message: 'Use the cancel action to cancel an order.' });
    }
    if (paymentStatus && !PAYMENT_STATUS_VALUES.includes(paymentStatus)) {
      return res.status(400).json({ success: false, message: `Invalid payment status: ${JSON.stringify(paymentStatus)}.` });
    }
    if (paymentMethod && !PAYMENT_METHOD_VALUES.includes(paymentMethod)) {
      return res.status(400).json({ success: false, message: 'Invalid payment method.' });
    }

    const existingOrder = await Order.findById(id);
    if (!existingOrder) {
      return res.status(404).json({ success: false, message: 'Order not found.' });
    }

    if (orderStatus && existingOrder.orderStatus === 'cancelled') {
      return res.status(400).json({ success: false, message: 'A cancelled order cannot be changed.' });
    }

    const updates = {};
    if (orderStatus) updates.orderStatus = orderStatus;
    if (paymentStatus) updates.paymentStatus = paymentStatus;
    if (paymentMethod) updates.paymentMethod = paymentMethod;

    if (paymentStatus === 'completed') {
      updates.remainingAmount = 0;
    }

    const hasSlotInfo = existingOrder.address?.city && existingOrder.scheduledDelivery;
    let slotHeld = Boolean(existingOrder.slotReserved);

    const goingCancelled = orderStatus === 'cancelled' && existingOrder.orderStatus !== 'cancelled';
    const goingFailed = paymentStatus === 'failed' && existingOrder.paymentStatus !== 'failed';
    if ((goingCancelled || goingFailed) && slotHeld && hasSlotInfo) {
      await releaseCitySlot(existingOrder.address.city, existingOrder.scheduledDelivery);
      updates.slotReserved = false;
      slotHeld = false;
    }

    if (
      existingOrder.paymentStatus === 'failed' &&
      ['pending', 'pending_upfront', 'completed'].includes(paymentStatus) &&
      !slotHeld &&
      hasSlotInfo &&
      existingOrder.orderStatus !== 'cancelled'
    ) {
      try {
        await reserveCitySlot(existingOrder.address.city, existingOrder.scheduledDelivery);
        updates.slotReserved = true;
      } catch (slotErr) {
        return res.status(slotErr.status || 409).json({ success: false, message: slotErr.message });
      }
    }

    const paymentChanged = paymentStatus && paymentStatus !== existingOrder.paymentStatus;
    const methodChanged = paymentMethod && paymentMethod !== existingOrder.paymentMethod;

    const historyEntries = [];
    if (paymentChanged) {
      historyEntries.push({
        action: 'payment_status_changed',
        by: 'admin',
        note: `${existingOrder.paymentStatus} -> ${paymentStatus}`,
      });
    }
    if (methodChanged) {
      historyEntries.push({
        action: 'payment_method_changed',
        by: 'admin',
        note: `${existingOrder.paymentMethod} -> ${paymentMethod}`,
      });
    }

    const updatedOrder = await Order.findByIdAndUpdate(
      id,
      {
        $set: updates,
        ...(historyEntries.length && { $push: { history: { $each: historyEntries } } }),
      },
      { new: true, runValidators: true }
    );

    updateOrderInJson(updatedOrder);

    // --- Automated WhatsApp Triggers ---
    const isNowPaid = ['completed', 'pending_upfront'].includes(updatedOrder.paymentStatus);
    const wasPaid = ['completed', 'pending_upfront'].includes(existingOrder.paymentStatus);
    const statusBecameConfirmed =
      orderStatus === 'confirmed' && existingOrder.orderStatus !== 'confirmed';
    const paymentBecamePaid = isNowPaid && !wasPaid;

    // 1) Payment status changed to Paid -> send Payment Received WhatsApp
    if (paymentBecamePaid) {
      sendPaymentReceivedWhatsApp(updatedOrder).catch((err) =>
        console.error('Payment received WhatsApp failed:', err)
      );
    }

    // 2) Order status is Confirmed AND Payment is Paid -> send Order Confirmation (6 details) WhatsApp
    if ((statusBecameConfirmed && isNowPaid) || (paymentBecamePaid && updatedOrder.orderStatus === 'confirmed')) {
      sendOrderConfirmationWhatsApp(updatedOrder).catch((err) =>
        console.error('Confirmed + Paid WhatsApp failed:', err)
      );
    }

    // 3) Order status is Confirmed AND delivery is Today -> send Event Day Reminder (if not already sent)
    if (
      updatedOrder.orderStatus === 'confirmed' &&
      isTodayInIST(updatedOrder.scheduledDelivery) &&
      !updatedOrder.eventDayReminderSent
    ) {
      Order.findOneAndUpdate(
        { _id: updatedOrder._id, eventDayReminderSent: { $ne: true } },
        { $set: { eventDayReminderSent: true } }
      )
        .then((claimed) => {
          if (claimed) return sendEventDayReminderWhatsApp(updatedOrder);
        })
        .catch((err) => console.error('Event day reminder WhatsApp failed:', err));
    }

    // Notify customer via Email, Push, and WhatsApp whenever orderStatus actually changes
    if (orderStatus && orderStatus !== existingOrder.orderStatus) {
      sendOrderStatusUpdateEmail(updatedOrder).catch((err) =>
        console.error('Status update notification failed:', err)
      );
    }

    return res.status(200).json({
      success: true,
      message: 'Order updated successfully.',
      order: {
        ...updatedOrder.toObject(),
        scheduledDeliveryFormatted: formatScheduledDelivery(updatedOrder.scheduledDelivery),
      },
    });
  } catch (error) {
    console.error('Error updating order status:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to update order.',
      error: error.message,
    });
  }
};

// ---------- Cancel an order ----------
const ADMIN_CANCELLABLE = ['processing', 'confirmed', 'manufacturing'];
const CUSTOMER_CANCELLABLE = ['processing', 'confirmed'];
const CUSTOMER_CUTOFF_HOURS = 24;

const restoreStock = async (items) => {
  const withIds = (items || []).filter((i) => i.productId);
  await Promise.all(
    withIds.map((i) =>
      Product.updateOne(
        { _id: i.productId, stock: { $type: 'number' } },
        { $inc: { stock: i.quantity } }
      ).catch((err) => console.error(`[Cancel] Stock restore failed for ${i.productId}:`, err.message))
    )
  );
  if (withIds.length) {
    await Product.updateMany(
      { _id: { $in: withIds.map((i) => i.productId) }, stock: { $gt: 0 } },
      { $set: { inStock: true } }
    ).catch((err) => console.error('[Cancel] inStock update failed:', err.message));
  }
};

const updateOrderInJson = async (order) => {
  try {
    const data = await fs.readFile(ordersJsonPath, 'utf8');
    const orders = JSON.parse(data);
    if (!Array.isArray(orders)) return;
    const idx = orders.findIndex((o) => o._id?.toString() === order._id.toString());
    if (idx === -1) return;
    orders[idx] = order.toObject({ virtuals: true });
    await fs.writeFile(ordersJsonPath, JSON.stringify(orders, null, 2));
  } catch (err) {
    console.error('Failed to update orders.json after update:', err);
  }
};

const cancelOrderCore = async (order, { reason, by, allowed }) => {
  const refundNeeded =
    order.paymentStatus === 'completed' ||
    (!!order.transactionId && order.paymentStatus !== 'failed');

  const set = {
    orderStatus: 'cancelled',
    cancelledAt: new Date(),
    cancelReason: String(reason || '').trim().slice(0, 500),
    cancelledBy: by,
  };
  if (refundNeeded) set.paymentStatus = 'refund_pending';

  const cancelled = await Order.findOneAndUpdate(
    { _id: order._id, orderStatus: { $in: allowed } },
    { $set: set },
    { new: true }
  );
  if (!cancelled) return null;

  const isOnline = ['phonepe', 'online'].includes(String(cancelled.paymentMethod || '').toLowerCase());
  const stockWasTaken = !isOnline || ['completed', 'pending_upfront'].includes(order.paymentStatus);
  if (stockWasTaken) await restoreStock(cancelled.items);

  if (cancelled.slotReserved && cancelled.address?.city && cancelled.scheduledDelivery) {
    await releaseCitySlot(cancelled.address.city, cancelled.scheduledDelivery);
    await Order.updateOne({ _id: cancelled._id }, { $set: { slotReserved: false } });
  }

  if (cancelled.sellerToken && typeof commissionController.cancelCommissionEntry === 'function') {
    try {
      await commissionController.cancelCommissionEntry(cancelled._id);
    } catch (err) {
      console.error('[Cancel] Commission reversal failed:', err);
    }
  }

  updateOrderInJson(cancelled);

  sendOrderStatusUpdateEmail(cancelled).catch((err) => console.error('Cancel notification failed:', err));

  return cancelled;
};

const respondCancelled = (res, cancelled) =>
  res.status(200).json({
    success: true,
    message: 'Order cancelled successfully.',
    order: {
      ...cancelled.toObject(),
      scheduledDeliveryFormatted: formatScheduledDelivery(cancelled.scheduledDelivery),
    },
    refundPending: cancelled.paymentStatus === 'refund_pending',
  });

// Admin: PATCH /orders/:id/cancel  { reason }
const adminCancelOrder = async (req, res) => {
  try {
    const { id } = req.params;
    if (!OBJECT_ID_RE.test(id)) {
      return res.status(400).json({ success: false, message: 'Invalid order id.' });
    }
    const order = await Order.findById(id);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found.' });

    if (order.orderStatus === 'cancelled') {
      return res.status(400).json({ success: false, message: 'This order is already cancelled.' });
    }
    if (!ADMIN_CANCELLABLE.includes(order.orderStatus)) {
      return res.status(400).json({
        success: false,
        message: `An order that is "${order.orderStatus}" can no longer be cancelled.`,
      });
    }

    const cancelled = await cancelOrderCore(order, {
      reason: req.body?.reason,
      by: 'admin',
      allowed: ADMIN_CANCELLABLE,
    });
    if (!cancelled) {
      return res.status(409).json({
        success: false,
        message: 'Order status just changed. Please refresh and try again.',
      });
    }
    return respondCancelled(res, cancelled);
  } catch (error) {
    console.error('Error cancelling order:', error);
    return res.status(500).json({ success: false, message: 'Failed to cancel order.', error: error.message });
  }
};

// Customer: POST /orders/:id/cancel  { email, reason }
const customerCancelOrder = async (req, res) => {
  try {
    const { id } = req.params;
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!OBJECT_ID_RE.test(id) || !email) {
      return res.status(400).json({ success: false, message: 'Order id and email are required.' });
    }

    const order = await Order.findById(id);
    if (!order || String(order.email || '').toLowerCase() !== email) {
      return res.status(404).json({ success: false, message: 'Order not found.' });
    }

    if (order.orderStatus === 'cancelled') {
      return res.status(400).json({ success: false, message: 'This order is already cancelled.' });
    }
    if (!CUSTOMER_CANCELLABLE.includes(order.orderStatus)) {
      return res.status(400).json({
        success: false,
        message: 'This order is already being prepared. Please contact support to cancel it.',
      });
    }
    if (order.scheduledDelivery) {
      const hoursLeft = (new Date(order.scheduledDelivery).getTime() - Date.now()) / 3600000;
      if (hoursLeft < CUSTOMER_CUTOFF_HOURS) {
        return res.status(400).json({
          success: false,
          message: `Orders can only be cancelled at least ${CUSTOMER_CUTOFF_HOURS} hours before the scheduled time. Please contact support.`,
        });
      }
    }

    const cancelled = await cancelOrderCore(order, {
      reason: req.body?.reason,
      by: 'customer',
      allowed: CUSTOMER_CANCELLABLE,
    });
    if (!cancelled) {
      return res.status(409).json({
        success: false,
        message: 'Order status just changed. Please refresh and try again.',
      });
    }
    return respondCancelled(res, cancelled);
  } catch (error) {
    console.error('Error cancelling order (customer):', error);
    return res.status(500).json({ success: false, message: 'Failed to cancel order.', error: error.message });
  }
};

// Order confirmation email
async function sendOrderConfirmationEmail(order) {
  const {
    email,
    customerName,
    items,
    addOns,
    totalAmount,
    address,
    scheduledDelivery,
    customOrderId,
    paymentMethod,
    paymentStatus,
    upfrontAmount,
    remainingAmount,
    transactionId,
    phone,
  } = order;

  if (!email) return;

  const subject = 'Your Order is Confirmed - Decoryy';

  const itemsSubtotal = (items || []).reduce((sum, item) => sum + item.price * item.quantity, 0);
  const addOnsTotal =
    addOns && addOns.length > 0
      ? addOns.reduce((sum, addOn) => sum + addOn.price * (addOn.quantity || 1), 0)
      : 0;
  const subtotal = itemsSubtotal + addOnsTotal;

  let shipping = 0;
  if (order.shippingCost !== undefined && order.shippingCost !== null) {
    shipping = order.shippingCost;
  } else {
    shipping = Math.max(0, totalAmount - subtotal);
  }

  const itemsHtml = (items || [])
    .map((item) => {
      const itemTotal = item.price * item.quantity;
      return `
    <tr>
      <td style="padding: 12px; border: 1px solid #FFECB3; vertical-align: top;">
        <strong>${item.name}</strong>
        ${item.image ? `<br/><img src="${item.image}" alt="${item.name}" style="max-width: 80px; max-height: 80px; margin-top: 5px; border-radius: 5px;" />` : ''}
      </td>
      <td style="padding: 12px; border: 1px solid #FFECB3; text-align: center; vertical-align: top;">${item.quantity}</td>
      <td style="padding: 12px; border: 1px solid #FFECB3; text-align: right; vertical-align: top;">₹${item.price.toFixed(2)}</td>
      <td style="padding: 12px; border: 1px solid #FFECB3; text-align: right; vertical-align: top; font-weight: bold;">₹${itemTotal.toFixed(2)}</td>
    </tr>
  `;
    })
    .join('');

  let addOnsHtml = '';
  if (addOns && addOns.length > 0) {
    const addOnRows = addOns
      .map((addOn) => {
        const addOnTotal = addOn.price * (addOn.quantity || 1);
        return `
        <tr>
          <td style="padding: 10px; border: 1px solid #FFECB3;">+ ${addOn.name} ${addOn.quantity > 1 ? `(x${addOn.quantity})` : ''}</td>
          <td style="padding: 10px; border: 1px solid #FFECB3; text-align: center;">${addOn.quantity || 1}</td>
          <td style="padding: 10px; border: 1px solid #FFECB3; text-align: right;">₹${addOn.price.toFixed(2)}</td>
          <td style="padding: 10px; border: 1px solid #FFECB3; text-align: right; font-weight: bold;">₹${addOnTotal.toFixed(2)}</td>
        </tr>
      `;
      })
      .join('');

    addOnsHtml = `
      <h3 style="color: #444; border-bottom: 2px solid #FFD700; padding-bottom: 5px; margin-top: 25px; margin-bottom: 10px; font-size: 18px;">Add-Ons</h3>
      <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
        <thead>
          <tr>
            <th style="padding: 10px; border: 1px solid #FFECB3; background: #FFF176; text-align: left;">Item</th>
            <th style="padding: 10px; border: 1px solid #FFECB3; background: #FFF176; text-align: center;">Qty</th>
            <th style="padding: 10px; border: 1px solid #FFECB3; background: #FFF176; text-align: right;">Unit Price</th>
            <th style="padding: 10px; border: 1px solid #FFECB3; background: #FFF176; text-align: right;">Total</th>
          </tr>
        </thead>
        <tbody>${addOnRows}</tbody>
      </table>`;
  }

  let mapLink = '';
  if (
    address &&
    address.location &&
    Array.isArray(address.location.coordinates) &&
    address.location.coordinates.length === 2
  ) {
    const [lng, lat] = address.location.coordinates;
    mapLink = `<br/><a href="https://www.google.com/maps?q=${lat},${lng}" target="_blank" style="color: #E65100; font-weight: bold; text-decoration: none;">View on Map</a>`;
  }

  const addressHtml = `
    <p style="margin: 0; line-height: 1.8; font-size: 14px;">
      <strong>${customerName}</strong><br/>
      ${(address && address.street) || ''}<br/>
      ${address && address.city ? address.city + ', ' : ''}${(address && address.pincode) || ''}<br/>
      ${(address && address.country) || 'India'}
      ${mapLink}
    </p>
  `;

  let scheduledDeliveryHtml = '';
  if (scheduledDelivery) {
    const deliveryDate = new Date(scheduledDelivery);
    const options = {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: 'Asia/Kolkata',
    };
    const formattedDate = deliveryDate.toLocaleString('en-IN', options);
    scheduledDeliveryHtml = `
      <div style="margin-bottom: 20px; padding: 12px; background-color: #FFF9C4; border-left: 4px solid #FBC02D; border-radius: 5px; color: #444;">
        <strong style="font-size: 16px;">Scheduled Delivery:</strong><br/>
        <span style="font-size: 15px;">${formattedDate}</span>
      </div>
    `;
  }

  const paymentMethodText =
    paymentMethod === 'cod'
      ? 'Cash on Delivery'
      : paymentMethod === 'phonepe' || paymentMethod === 'online'
      ? 'Online Payment (PhonePe)'
      : paymentMethod || 'N/A';

  const paymentStatusText =
    paymentStatus === 'completed'
      ? 'Paid'
      : paymentStatus === 'pending_upfront'
      ? 'Upfront Paid'
      : paymentStatus === 'failed'
      ? 'Failed'
      : 'Pending';
  const paymentStatusColor = ['completed', 'pending_upfront'].includes(paymentStatus) ? '#4CAF50' : '#FF9800';

  let paymentDetailsHtml = `
    <div style="margin-bottom: 20px; padding: 12px; background-color: #F0F4F8; border-left: 4px solid #2196F3; border-radius: 5px;">
      <strong style="font-size: 16px; color: #1976D2;">Payment Method:</strong> ${paymentMethodText}<br/>
      <strong style="font-size: 16px; color: #1976D2;">Status:</strong> <span style="color: ${paymentStatusColor}; font-weight: bold;">${paymentStatusText}</span><br/>
      ${upfrontAmount > 0 ? `<span style="font-size: 14px;">Upfront Amount: ₹${Number(upfrontAmount).toFixed(2)}</span><br/>` : ''}
      ${remainingAmount > 0 ? `<span style="font-size: 14px;">Remaining Due on Delivery: ₹${Number(remainingAmount).toFixed(2)}</span><br/>` : ''}
      ${transactionId ? `<span style="font-size: 14px;">Transaction ID: ${transactionId}</span>` : ''}
    </div>
  `;

  const orderDate = new Date(order.createdAt || new Date()).toLocaleString('en-IN', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'Asia/Kolkata',
  });

  const htmlBody = `
    <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; max-width: 650px; margin: 0 auto; background-color: #FFFFFF; border: 3px solid #FFD700; border-radius: 12px; padding: 25px;">
      <div style="text-align: center; background: linear-gradient(135deg, #FFD700 0%, #FFA000 100%); padding: 25px; border-radius: 10px; margin-bottom: 25px;">
        <h1 style="color: #FFFFFF; margin: 0; font-size: 28px;">Order Confirmed</h1>
        <p style="color: #FFFFFF; margin: 10px 0 0 0; font-size: 16px;">Thank you for your order with Decoryy</p>
      </div>

      <div style="background-color: #FFF9C4; padding: 15px; border-radius: 8px; margin-bottom: 20px; border-left: 5px solid #FFC107;">
        <p style="color: #333; font-size: 16px; line-height: 1.6; margin: 0;">
          Hello <strong style="color: #E65100;">${customerName}</strong>, your celebration preparations are in motion.
        </p>
      </div>

      ${scheduledDeliveryHtml}
      ${paymentDetailsHtml}

      <div style="background-color: #F5F5F5; padding: 15px; border-radius: 8px; margin-bottom: 20px;">
        <h2 style="color: #E65100; margin: 0 0 10px 0; font-size: 18px; border-bottom: 2px solid #FFD700; padding-bottom: 5px;">Order Information</h2>
        <p style="margin: 5px 0;"><strong>Order ID:</strong> #${customOrderId}</p>
        <p style="margin: 5px 0;"><strong>Order Date:</strong> ${orderDate}</p>
        ${phone ? `<p style="margin: 5px 0;"><strong>Contact:</strong> ${phone}</p>` : ''}
      </div>

      <div style="background-color: #E3F2FD; padding: 15px; border-radius: 8px; margin-bottom: 20px; border-left: 5px solid #2196F3;">
        <h3 style="color: #1976D2; margin: 0 0 10px 0; font-size: 18px;">Delivery Address</h3>
        ${addressHtml}
      </div>

      <div style="background-color: #FFFDE7; padding: 20px; border-radius: 8px; margin-bottom: 20px; border: 2px solid #FFD700;">
        <h2 style="color: #E65100; margin: 0 0 15px 0; font-size: 20px; text-align: center;">Bill Summary</h2>
        <table style="width: 100%; border-collapse: collapse; background-color: #FFFFFF;">
          <thead>
            <tr>
              <th style="padding: 10px; border: 1px solid #FFECB3; background: #FFF176; text-align: left;">Item</th>
              <th style="padding: 10px; border: 1px solid #FFECB3; background: #FFF176; text-align: center;">Qty</th>
              <th style="padding: 10px; border: 1px solid #FFECB3; background: #FFF176; text-align: right;">Price</th>
              <th style="padding: 10px; border: 1px solid #FFECB3; background: #FFF176; text-align: right;">Total</th>
            </tr>
          </thead>
          <tbody>${itemsHtml}</tbody>
        </table>
        ${addOnsHtml}
        <div style="background-color: #FFFFFF; padding: 15px; border-radius: 8px; margin-top: 15px;">
          <p style="margin: 5px 0; text-align: right;">Subtotal: <strong>₹${subtotal.toFixed(2)}</strong></p>
          ${shipping > 0 ? `<p style="margin: 5px 0; text-align: right;">Shipping: <strong>₹${shipping.toFixed(2)}</strong></p>` : ''}
          <p style="margin: 8px 0; text-align: right; font-size: 18px; color: #E65100;">Grand Total: <strong>₹${Number(totalAmount).toFixed(2)}</strong></p>
        </div>
      </div>
    </div>
  `;

  if (process.env.EMAIL_USER && process.env.EMAIL_PASS) {
    await transporter.sendMail({
      from: `"Decoryy" <${process.env.EMAIL_USER}>`,
      to: email,
      subject,
      html: htmlBody,
    });
  }
}

const getOrdersByEmail = async (req, res) => {
  try {
    const userEmail = req.query.email;
    if (!userEmail) {
      return res.status(400).json({ success: false, message: 'Email query parameter is required.' });
    }
    const safeEmail = String(userEmail).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const orders = await Order.find({ email: { $regex: new RegExp(`^${safeEmail}$`, 'i') } }).sort({
      createdAt: -1,
    });

    const formattedOrders = orders.map((order) => ({
      ...order.toObject(),
      scheduledDeliveryFormatted: formatScheduledDelivery(order.scheduledDelivery),
    }));

    res.status(200).json({ success: true, orders: formattedOrders });
  } catch (error) {
    console.error('Error fetching orders:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch orders.', error: error.message });
  }
};

const getOrderById = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found.' });
    }

    const formattedOrder = {
      ...order.toObject(),
      scheduledDeliveryFormatted: formatScheduledDelivery(order.scheduledDelivery),
    };

    res.status(200).json({ success: true, order: formattedOrder });
  } catch (error) {
    console.error('Error fetching order by ID:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch order.', error: error.message });
  }
};

async function appendOrderToJson(order) {
  try {
    let orders = [];
    try {
      const data = await fs.readFile(ordersJsonPath, 'utf8');
      orders = JSON.parse(data);
      if (!Array.isArray(orders)) orders = [];
    } catch (err) {
      orders = [];
    }
    orders.push(order.toObject ? order.toObject({ virtuals: true }) : order);
    await fs.writeFile(ordersJsonPath, JSON.stringify(orders, null, 2));
  } catch (err) {
    console.error('Failed to append order to orders.json:', err);
  }
}

async function sendOrderStatusUpdateEmail(order) {
  const { email, customerName, orderStatus, customOrderId } = order;
  const isCancelled = orderStatus === 'cancelled';
  const subject = isCancelled
    ? `Order Cancelled: #${customOrderId}`
    : `Order Status Update: #${customOrderId}`;

  // In-app + phone push notification for the status change.
  emit('order.status', { order, status: orderStatus });

  // Send WhatsApp status update (non-blocking)
  sendOrderStatusWhatsApp(order).catch((err) =>
    console.error('Status WhatsApp notification failed:', err)
  );

  const refundNote =
    isCancelled && order.paymentStatus === 'refund_pending'
      ? `<p>Your payment will be refunded to your original payment method. If you don't receive it within 5–7 business days, please contact us.</p>`
      : '';

  const htmlBody = isCancelled
    ? `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 2px solid #E53935; border-radius: 10px;">
      <h2>Hi ${customerName},</h2>
      <p>Your order <strong>#${customOrderId}</strong> has been <strong>cancelled</strong>.</p>
      ${order.cancelReason ? `<p>Reason: ${order.cancelReason}</p>` : ''}
      ${refundNote}
      <p>If you have any questions, just reply to this email.</p>
    </div>
  `
    : `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 2px solid #FFD700; border-radius: 10px;">
      <h2>Hi ${customerName},</h2>
      <p>Your order <strong>#${customOrderId}</strong> has been updated to: <strong>${orderStatus.toUpperCase()}</strong>.</p>
    </div>
  `;

  if (email && process.env.EMAIL_USER && process.env.EMAIL_PASS) {
    await transporter.sendMail({
      from: `"Decoryy" <${process.env.EMAIL_USER}>`,
      to: email,
      subject,
      html: htmlBody,
    });
  }
}

module.exports = {
  createOrder,
  updateOrderStatus,
  getOrdersByEmail,
  getOrderById,
  deleteOrder,
  cleanupFailedOnlineOrder,
  expireAbandonedOnlineOrders,
  sendOrderStatusUpdateEmail,
  sendOrderStatusWhatsApp,
  sendPaymentReceivedWhatsApp,
  sendEventDayReminderWhatsApp,
  sendTodaysEventReminders,
  formatScheduledDelivery,
  adminCancelOrder,
  customerCancelOrder,
  sendOrderConfirmationEmail,
  sendOrderConfirmationWhatsApp,
  sanitizeItems,
  checkAvailability,
};