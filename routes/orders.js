// File: routes/orders.js
const express = require("express");
const Order = require("../models/Order");
const router = express.Router();
const fs = require('fs');
const path = require('path');
const {
  createOrder,
  getOrderById,
  updateOrderStatus,
  deleteOrder,
  formatScheduledDelivery,
  adminCancelOrder,
  customerCancelOrder,
  // getCityPrices,  // uncomment if you added the /prices endpoint from the price fix
} = require('../controllers/orderController');
const { adminVerifyPhonePe, abandonOnlinePayment } = require('../controllers/phonepeController');
const { authenticateToken, isAdmin } = require('../middleware/auth');
const userAuth = require('../middleware/userAuth');

const ordersFilePath = path.join(__dirname, '../data/orders.json');

const SETTABLE_STATUSES = ['processing', 'confirmed', 'manufacturing', 'shipped', 'delivered'];
const PAYMENT_STATUSES = ['pending', 'completed', 'failed', 'pending_upfront', 'refund_pending', 'refunded'];
const OBJECT_ID_RE = /^[a-f\d]{24}$/i;
const PROTECTED_FIELDS = ['cancelledAt', 'cancelReason', 'cancelledBy', '_id', 'customOrderId'];

// Query filter that excludes abandoned/failed online payment attempts
const UNPAID_ONLINE_FILTER = {
  paymentMethod: { $in: ['phonepe', 'online'] },
  paymentStatus: { $in: ['pending', 'processing', 'failed'] },
};

const readOrders = () => {
  try {
    if (fs.existsSync(ordersFilePath)) {
      const data = fs.readFileSync(ordersFilePath, 'utf8');
      return JSON.parse(data);
    }
    return [];
  } catch (error) {
    console.error('Error reading orders file:', error);
    return [];
  }
};

const writeOrders = (orders) => {
  try {
    const dirPath = path.dirname(ordersFilePath);
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
    }
    fs.writeFileSync(ordersFilePath, JSON.stringify(orders, null, 2));
  } catch (error) {
    console.error('Error writing orders file:', error);
    throw new Error('Failed to save order to JSON file');
  }
};

const syncJson = (id, updatedOrder) => {
  const orders = readOrders();
  const orderIndex = orders.findIndex((order) => order._id?.toString() === id);
  if (orderIndex !== -1) {
    orders[orderIndex] = updatedOrder.toObject({ virtuals: true });
    writeOrders(orders);
  }
};

// Delete order - PROTECTED
router.delete('/:id', authenticateToken, isAdmin, deleteOrder);

// Admin: Get all valid orders from MongoDB (excludes unpaid/failed online drafts unless ?includeUnpaid=true)
router.get('/json', authenticateToken, isAdmin, async (req, res) => {
  try {
    const query = req.query.includeUnpaid === 'true' ? {} : { $nor: [UNPAID_ONLINE_FILTER] };
    const orders = await Order.find(query).sort({ createdAt: -1 });

    const formattedOrders = orders.map((order) => ({
      ...order.toObject(),
      scheduledDeliveryFormatted: formatScheduledDelivery(order.scheduledDelivery),
    }));

    res.json({ success: true, orders: formattedOrders });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to fetch orders from MongoDB', error: error.message });
  }
});

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Customer: orders of the logged-in user (by phone, email or user id)
router.get('/user/history', userAuth, async (req, res) => {
  try {
    const u = req.user || {};
    const conditions = [];

    // Phone (skip Google placeholder "pending-...")
    const rawPhone = String(u.phone || '');
    if (rawPhone && !rawPhone.startsWith('pending-')) {
      const digits = rawPhone.replace(/\D/g, '');
      if (digits.length >= 10) {
        const last10 = digits.slice(-10);
        // Schema stores 10 digits, but keep old formats for safety
        conditions.push({ phone: { $in: [last10, `91${last10}`, `+91${last10}`] } });
      }
    }

    // Email (schema stores it lowercased, so plain equality works and uses the index)
    const email = String(u.email || '').trim().toLowerCase();
    if (email) conditions.push({ email });

    if (conditions.length === 0) {
      return res.json({ success: true, orders: [] });
    }

    const orders = await Order.find({
      $or: conditions,
      $nor: [UNPAID_ONLINE_FILTER],
    }).sort({ createdAt: -1 });

    res.json({ success: true, orders });
  } catch (error) {
    console.error('Error fetching user orders:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch orders' });
  }
});

// Create order (COD)
router.post("/", createOrder);

// Live city prices for checkout (only if you added getCityPrices from the price fix)
// router.post('/prices', getCityPrices);

// User pressed Back / left the PhonePe page: check with PhonePe, then free the slot.
// POST /api/orders/:id/online-failed   (:id = "MT..." merchant order id or Mongo _id)
router.post('/:id/online-failed', abandonOnlinePayment);

// Cancel order
router.patch('/:id/cancel', authenticateToken, isAdmin, adminCancelOrder);
router.post('/:id/cancel', customerCancelOrder);

// Admin: check an order's payment with PhonePe and update its status
router.post('/:id/verify-payment', authenticateToken, isAdmin, adminVerifyPhonePe);

// Update order status, payment status and/or payment method
router.put("/:id/status", authenticateToken, isAdmin, updateOrderStatus);

// General order update endpoint
router.put("/:id", authenticateToken, isAdmin, async (req, res) => {
  try {
    const { id } = req.params;

    if (!OBJECT_ID_RE.test(id)) {
      return res.status(400).json({ success: false, message: 'Invalid order id' });
    }

    const updateData = { ...req.body };
    PROTECTED_FIELDS.forEach((f) => delete updateData[f]);

    if (updateData.orderStatus && !SETTABLE_STATUSES.includes(updateData.orderStatus)) {
      return res.status(400).json({
        success: false,
        message: updateData.orderStatus === 'cancelled'
          ? 'Use the cancel action to cancel an order.'
          : 'Invalid order status',
      });
    }

    if (updateData.paymentStatus && !PAYMENT_STATUSES.includes(updateData.paymentStatus)) {
      return res.status(400).json({ success: false, message: 'Invalid payment status' });
    }

    const filter = { _id: id };
    if (updateData.orderStatus) filter.orderStatus = { $ne: 'cancelled' };

    const updatedOrder = await Order.findOneAndUpdate(
      filter,
      updateData,
      { new: true, runValidators: true }
    );

    if (!updatedOrder) {
      const exists = await Order.exists({ _id: id });
      if (!exists) {
        return res.status(404).json({ success: false, message: 'Order not found' });
      }
      return res.status(400).json({ success: false, message: 'A cancelled order cannot be changed.' });
    }

    syncJson(id, updatedOrder);

    res.json({ success: true, order: updatedOrder });
  } catch (error) {
    console.error('Error updating order:', error);
    if (error.name === 'ValidationError') {
      return res.status(400).json({
        success: false,
        message: 'Invalid order data',
        errors: Object.values(error.errors).map((err) => err.message),
      });
    }
    res.status(500).json({
      success: false,
      message: 'Failed to update order',
      error: error.message,
    });
  }
});

// Route to get a single order by its ID
router.get('/:id', getOrderById);

module.exports = router;