const express = require('express');
const mongoose = require('mongoose');
const Order = require('../models/Order');
const { toTemplate, ping, POPULATE_SELLER, STATUS_TO_ORDER } = require('../utils/salesmanBooking');
const { authenticateVendor } = require('../middleware/vendorAuth');
const { sendOrderStatusUpdateEmail } = require('../controllers/orderController');

const router = express.Router();
router.use(authenticateVendor);

const sellerIdOf = (req) => String(req.vendor?.sellerId || '');

router.get('/', async (req, res) => {
  try {
    const sid = sellerIdOf(req);
    if (!mongoose.isValidObjectId(sid)) return res.status(401).json({ success: false, message: 'Vendor not found.' });

    const filter = { assignedVendor: sid };
    if (STATUS_TO_ORDER[req.query.status]) {
      filter.orderStatus = { $in: STATUS_TO_ORDER[req.query.status] };
    }

    const rows = await Order.find(filter)
      .populate('createdBySalesman', 'name phone')
      .populate('assignedVendor', POPULATE_SELLER)
      .sort({ scheduledDelivery: 1 })
      .limit(200);

    res.json({ success: true, bookings: rows.map(toTemplate) });
  } catch (e) {
    console.error('[vendorSalesBookings] list:', e);
    res.status(500).json({ success: false, message: 'Could not load bookings.' });
  }
});

router.patch('/:id/complete', async (req, res) => {
  try {
    const sid = sellerIdOf(req);
    if (!mongoose.isValidObjectId(req.params.id) || !mongoose.isValidObjectId(sid)) {
      return res.status(400).json({ success: false, message: 'Invalid request.' });
    }

    const o = await Order.findOne({ _id: req.params.id, assignedVendor: sid });
    if (!o) return res.status(404).json({ success: false, message: 'Booking not found.' });
    if (o.orderStatus === 'cancelled' || o.orderStatus === 'delivered') {
      return res.status(400).json({ success: false, message: `This booking is already ${o.orderStatus}.` });
    }

    o.orderStatus = 'delivered';
    o.completedAt = new Date();
    o.history.push({ action: 'completed', by: 'vendor', byName: req.vendor.username || 'Ground team' });
    await o.save();
    await o.populate('assignedVendor', POPULATE_SELLER);

    sendOrderStatusUpdateEmail(o).catch(() => {});
    ping(req, 'completed', o._id);
    res.json({ success: true, booking: toTemplate(o) });
  } catch (e) {
    console.error('[vendorSalesBookings] complete:', e);
    res.status(500).json({ success: false, message: 'Could not update booking.' });
  }
});

module.exports = router;