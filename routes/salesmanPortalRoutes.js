const express = require('express');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const multer = require('multer');
const cloudinary = require('cloudinary').v2;
const Salesman = require('../models/Salesman');
const Order = require('../models/Order');
const Seller = require('../models/Seller');
const Counter = require('../models/Counter');
const { authenticateSalesman, signSalesmanToken } = require('../middleware/salesmanAuth');
const { reserveCitySlot, releaseCitySlot } = require('../utils/slotManager');
const { sendOrderConfirmationWhatsApp, sendOrderStatusUpdateEmail } = require('../controllers/orderController');
const { emit } = require('../notifications');
const U = require('../utils/salesmanBooking');

const router = express.Router();
const fail = (res, code, message) => res.status(code).json({ success: false, message });

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (/^image\/(jpeg|png|webp)$/.test(file.mimetype)) return cb(null, true);
    cb(new Error('Only JPG, PNG, or WEBP images are allowed.'));
  },
}).single('referenceImage');

const uploadToCloudinary = (buffer) =>
  new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: 'decoryy/salesman-bookings',
        resource_type: 'image',
        transformation: [{ width: 1200, crop: 'limit', quality: 'auto', fetch_format: 'auto' }],
      },
      (err, result) => {
        if (err) return reject(err);
        resolve(result.secure_url);
      }
    );
    stream.end(buffer);
  });

/* ---------- Helper: Strictly separate Salesman collection vs Vendor collection ---------- */
function getSalesmanAdvance(orderDoc) {
  // 1. Explicit salesmanAdvance field if saved
  if (typeof orderDoc.salesmanAdvance === 'number' && !Number.isNaN(orderDoc.salesmanAdvance)) {
    return orderDoc.salesmanAdvance;
  }
  // 2. Check history for salesman's recorded advance payment
  if (Array.isArray(orderDoc.history)) {
    const payEntries = orderDoc.history.filter((h) => h.by === 'salesman' && h.action === 'payment' && h.note);
    if (payEntries.length > 0) {
      const m = String(payEntries[payEntries.length - 1].note).match(/₹\s*(\d+(?:\.\d+)?)/);
      if (m) return Number(m[1]);
    }
  }
  // 3. Fallback: if vendor already marked order paid/completed, upfrontAmount may have been overwritten to total
  const total = Number(orderDoc.totalAmount || 0);
  const upfront = Number(orderDoc.upfrontAmount || 0);
  const vendorMarkedPaid =
    orderDoc.paymentStatus === 'completed' ||
    orderDoc.paymentStatus === 'paid' ||
    Boolean(orderDoc.fullPaymentCollected);

  if (vendorMarkedPaid && upfront >= total && !orderDoc.collectedFromVendor) {
    return 0;
  }
  return upfront;
}

function formatBookingForSalesman(orderDoc) {
  const tpl = U.toTemplate(orderDoc);
  const total = Number(orderDoc.totalAmount || tpl.totalAmount || 0);
  const salesmanAdvance = Math.min(total, Math.max(0, getSalesmanAdvance(orderDoc)));
  const vendorDue = Math.max(0, total - salesmanAdvance);

  const vendorCollectedCustomer = Boolean(
    orderDoc.paymentStatus === 'completed' ||
    orderDoc.paymentStatus === 'paid' ||
    orderDoc.fullPaymentCollected ||
    (vendorDue > 0 && Number(orderDoc.remainingAmount ?? vendorDue) === 0)
  );

  // ONLY true when there was nothing due to vendor OR salesman explicitly confirmed collecting from vendor
  const collectedFromVendor = vendorDue === 0 ? true : Boolean(orderDoc.collectedFromVendor);

  // Salesman's actual collected money = initial advance + (vendorDue ONLY IF collectedFromVendor is true)
  const salesmanCollected = salesmanAdvance + (collectedFromVendor ? vendorDue : 0);
  const pendingFromVendor = vendorDue > 0 && !collectedFromVendor ? vendorDue : 0;
  const pendingFromCustomer = !vendorCollectedCustomer ? vendorDue : 0;

  return {
    ...tpl,
    totalAmount: total,
    salesmanAdvance,
    advancePaid: salesmanCollected,
    salesmanCollected,
    vendorDue,
    vendorCollectedCustomer,
    collectedFromVendor,
    pendingFromVendor,
    pendingFromCustomer,
    balance: Math.max(0, total - salesmanCollected),
  };
}

/* ---------- Auth ---------- */

router.post('/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) return fail(res, 400, 'Username and password are required.');

    const s = await Salesman.findOne({ username: String(username).toLowerCase().trim() }).select('+password');
    const ok = s && (await bcrypt.compare(String(password), s.password));
    if (!ok) return fail(res, 401, 'Invalid username or password.');
    if (!s.isActive) return fail(res, 403, 'Your account is disabled. Contact admin.');

    s.lastLoginAt = new Date();
    await s.save();

    res.json({
      success: true,
      token: signSalesmanToken(s),
      salesman: { id: s._id, _id: s._id, name: s.name, username: s.username, phone: s.phone, city: s.city },
    });
  } catch (e) {
    console.error('[salesmanPortal] login:', e);
    fail(res, 500, 'Login failed.');
  }
});

router.use(authenticateSalesman);

router.get('/auth/me', (req, res) => res.json({ success: true, salesman: req.salesman }));

/* ---------- Availability ---------- */

router.get('/availability', async (req, res) => {
  try {
    const { city, date } = req.query;
    if (!date || !U.dayRange(date)) return fail(res, 400, 'A valid date is required.');
    const info = await U.getCityDateAvailability(city, date);
    if (info.error) return fail(res, 400, info.error);
    res.json({ success: true, ...info });
  } catch (e) {
    console.error('[salesmanPortal] availability:', e);
    fail(res, 500, 'Could not check availability.');
  }
});

/* ---------- Bookings ---------- */

router.get('/bookings', async (req, res) => {
  try {
    const q = { createdBySalesman: req.salesman._id };
    if (U.STATUS_TO_ORDER[req.query.status]) {
      q.orderStatus = { $in: U.STATUS_TO_ORDER[req.query.status] };
    }
    const range = U.rangeFilter(req.query.from, req.query.to);
    if (range) q.scheduledDelivery = range;

    const rows = await Order.find(q)
      .populate('assignedVendor', U.POPULATE_SELLER)
      .sort({ scheduledDelivery: -1, createdAt: -1 })
      .limit(300);

    res.json({ success: true, bookings: rows.map(formatBookingForSalesman) });
  } catch (e) {
    console.error('[salesmanPortal] bookings:', e);
    fail(res, 500, 'Could not load bookings.');
  }
});

router.post('/bookings', (req, res) => {
  upload(req, res, async (uploadErr) => {
    if (uploadErr) return fail(res, 400, uploadErr.message || 'Image upload failed.');

    try {
      const b = req.body || {};
      const customerName = String(b.customerName || '').trim();
      const customerPhone = String(b.customerPhone || '').trim();
      const customerWhatsapp = String(b.customerWhatsapp || customerPhone).trim();
      const city = String(b.city || req.salesman.city || '').trim();
      const address = String(b.address || '').trim();
      const eventDate = String(b.eventDate || '').trim();
      const timeSlot = String(b.timeSlot || b.eventTime || '').trim();
      const occasion = String(b.occasion || b.eventType || 'Custom Event Decoration').trim();
      const decorationDetails = String(b.decorationDetails || b.details || b.notes || '').trim();
      const balloonColours = String(b.balloonColours || '').trim();
      const otherChanges = String(b.otherChanges || '').trim();
      const mapLink = String(b.mapLink || '').trim();
      const paymentMode = ['UPI', 'Cash', 'Other'].includes(b.paymentMode) ? b.paymentMode : 'Cash';

      const total = Number(b.totalAmount);
      const advance = Number(b.advancePaid || 0);

      if (!customerName || !customerPhone || !eventDate || !city || !address) {
        return fail(res, 400, 'Customer name, phone, city, address, and event date are required.');
      }
      if (!U.dayRange(eventDate)) return fail(res, 400, 'Invalid event date.');
      if (!Number.isFinite(total) || total <= 0) return fail(res, 400, 'Enter a valid total budget.');
      if (!Number.isFinite(advance) || advance < 0) return fail(res, 400, 'Advance cannot be negative.');
      if (advance > total) return fail(res, 400, 'Advance cannot be more than the total budget.');

      const scheduledDelivery = new Date(`${eventDate}T12:00:00+05:30`);

      let refImageUrl = '';
      if (req.file?.buffer) {
        refImageUrl = await uploadToCloudinary(req.file.buffer);
      }

      let assignedVendor = null;
      const history = [
        { action: 'created', by: 'salesman', byName: req.salesman.name },
        ...(advance > 0 ? [{ action: 'payment', by: 'salesman', byName: req.salesman.name, note: `Advance ₹${advance}` }] : []),
      ];

      if (b.sellerId) {
        if (!U.isValidId(b.sellerId)) return fail(res, 400, 'Invalid vendor.');
        const seller = await Seller.findOne({ _id: b.sellerId, ...U.SELLER_ACTIVE_FILTER });
        if (!seller) return fail(res, 404, 'Vendor not found or not active.');
        if ((await U.busySellerIds(eventDate)).includes(String(b.sellerId))) {
          return fail(res, 409, 'That vendor is already booked on this date.');
        }
        assignedVendor = seller._id;
        history.push({ action: 'assigned', by: 'salesman', byName: req.salesman.name, note: seller.name });
      }

      let slotReserved = false;
      try {
        await reserveCitySlot(city, scheduledDelivery);
        slotReserved = true;
      } catch (slotErr) {
        return fail(res, slotErr.status || 409, slotErr.message || 'No slots available on this date.');
      }

      let customOrderId;
      try {
        const seq = await Counter.getNextSequence('order');
        customOrderId = `decorationcelebration${seq}`;
      } catch {
        customOrderId = `decorationcelebration${Date.now()}`;
      }

      const balance = Math.max(0, total - advance);
      const paymentStatus = balance === 0 ? 'completed' : advance > 0 ? 'pending_upfront' : 'pending';

      let order;
      try {
        order = await Order.create({
          customOrderId,
          customerName,
          phone: customerPhone,
          whatsappPhone: customerWhatsapp,
          address: {
            street: address,
            city,
            pincode: String(b.pincode || '000000'),
            country: 'India',
          },
          mapLink,
          scheduledDelivery,
          timeSlot,
          slotReserved,
          items: [
            {
              name: occasion,
              price: total,
              quantity: 1,
              image: refImageUrl,
            },
          ],
          occasion,
          decorationDetails,
          balloonColours,
          otherChanges,
          referenceImage: refImageUrl,
          totalAmount: total,
          finalTotal: total,
          upfrontAmount: advance,
          salesmanAdvance: advance,
          remainingAmount: balance,
          collectedFromVendor: balance === 0,
          paymentMethod: paymentMode,
          paymentStatus,
          orderStatus: 'confirmed',
          source: 'salesman',
          createdBySalesman: req.salesman._id,
          assignedVendor,
          history,
        });
      } catch (createErr) {
        if (slotReserved) await releaseCitySlot(city, scheduledDelivery).catch(() => {});
        throw createErr;
      }

      await order.populate('assignedVendor', U.POPULATE_SELLER);
      sendOrderConfirmationWhatsApp(order).catch(() => {});
      emit('order.created', { order, req });
      U.ping(req, 'created', order._id);

      res.status(201).json({ success: true, booking: formatBookingForSalesman(order) });
    } catch (e) {
      console.error('[salesmanPortal] createBooking:', e);
      fail(res, 500, e.message || 'Could not create booking.');
    }
  });
});

const ownOrder = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    fail(res, 400, 'Invalid booking id.');
    return null;
  }
  const o = await Order.findOne({ _id: req.params.id, createdBySalesman: req.salesman._id });
  if (!o) {
    fail(res, 404, 'Booking not found.');
    return null;
  }
  return o;
};

router.patch('/bookings/:id/payment', async (req, res) => {
  try {
    const o = await ownOrder(req, res);
    if (!o) return;
    if (o.orderStatus === 'cancelled') return fail(res, 400, 'This booking is cancelled.');

    // Toggle whether salesman collected the remaining amount from the vendor
    if (typeof req.body.collectedFromVendor === 'boolean') {
      const flag = req.body.collectedFromVendor;
      // Preserve initial salesman advance before saving flag
      const initialAdv = getSalesmanAdvance(o);
      o.set('salesmanAdvance', initialAdv);
      o.set('collectedFromVendor', flag);
      o.collectedFromVendor = flag;

      o.history.push({
        action: 'vendor_settlement',
        by: 'salesman',
        byName: req.salesman.name,
        note: flag ? 'Collected remaining balance from vendor' : 'Marked vendor collection pending',
      });
      await o.save();
      await o.populate('assignedVendor', U.POPULATE_SELLER);
      U.ping(req, 'payment', o._id);
      return res.json({ success: true, booking: formatBookingForSalesman(o) });
    }

    // Direct advance update by salesman
    const advance = Number(req.body.advancePaid);
    if (!Number.isFinite(advance) || advance < 0) return fail(res, 400, 'Invalid amount.');
    if (advance > o.totalAmount) return fail(res, 400, 'Advance cannot be more than the total amount.');

    const balance = Math.max(0, o.totalAmount - advance);
    o.upfrontAmount = advance;
    o.set('salesmanAdvance', advance);
    o.remainingAmount = balance;
    o.paymentStatus = balance === 0 ? 'completed' : advance > 0 ? 'pending_upfront' : 'pending';
    if (['UPI', 'Cash', 'Other'].includes(req.body.paymentMode)) {
      o.paymentMethod = req.body.paymentMode;
    }

    o.history.push({ action: 'payment', by: 'salesman', byName: req.salesman.name, note: `Advance ₹${advance}` });
    await o.save();
    await o.populate('assignedVendor', U.POPULATE_SELLER);

    U.ping(req, 'payment', o._id);
    res.json({ success: true, booking: formatBookingForSalesman(o) });
  } catch (e) {
    console.error('[salesmanPortal] payment:', e);
    fail(res, 500, 'Could not update payment.');
  }
});

router.patch('/bookings/:id/cancel', async (req, res) => {
  try {
    const o = await ownOrder(req, res);
    if (!o) return;
    if (o.orderStatus === 'cancelled') return fail(res, 400, 'This booking is already cancelled.');
    if (o.orderStatus === 'delivered') return fail(res, 400, 'Completed bookings cannot be cancelled.');

    o.orderStatus = 'cancelled';
    o.cancelledAt = new Date();
    o.cancelledBy = 'salesman';
    o.cancelReason = String(req.body.reason || '').trim().slice(0, 500);
    o.history.push({ action: 'cancelled', by: 'salesman', byName: req.salesman.name, note: o.cancelReason });

    if (o.slotReserved && o.address?.city && o.scheduledDelivery) {
      await releaseCitySlot(o.address.city, o.scheduledDelivery).catch(() => {});
      o.slotReserved = false;
    }

    await o.save();
    await o.populate('assignedVendor', U.POPULATE_SELLER);
    sendOrderStatusUpdateEmail(o).catch(() => {});
    U.ping(req, 'cancelled', o._id);

    res.json({ success: true, booking: formatBookingForSalesman(o) });
  } catch (e) {
    console.error('[salesmanPortal] cancel:', e);
    fail(res, 500, 'Could not cancel booking.');
  }
});

/* ---------- Performance (Strictly counts salesman's own collected money) ---------- */

router.get('/performance', async (req, res) => {
  try {
    const match = { createdBySalesman: new mongoose.Types.ObjectId(String(req.salesman._id)) };
    const range = U.rangeFilter(req.query.from, req.query.to);
    if (range) match.scheduledDelivery = range;

    const [{ rows, totals }, orders] = await Promise.all([
      U.performanceBySalesman(match),
      Order.find(match).lean(),
    ]);

    let salesmanCollectedTotal = 0;
    let pendingFromVendorTotal = 0;
    let pendingFromCustomerTotal = 0;

    orders.forEach((o) => {
      if (o.orderStatus === 'cancelled') return;
      const formatted = formatBookingForSalesman(o);
      salesmanCollectedTotal += formatted.salesmanCollected;
      pendingFromVendorTotal += formatted.pendingFromVendor;
      pendingFromCustomerTotal += formatted.pendingFromCustomer;
    });

    const base = rows[0] || totals || {};
    const performance = {
      ...base,
      collected: salesmanCollectedTotal,
      pendingFromVendor: pendingFromVendorTotal,
      pendingFromCustomer: pendingFromCustomerTotal,
    };

    res.json({ success: true, performance, totals: performance });
  } catch (e) {
    console.error('[salesmanPortal] performance:', e);
    fail(res, 500, 'Could not load performance.');
  }
});

module.exports = router;