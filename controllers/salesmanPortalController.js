const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const Salesman = require('../models/Salesman');
const SalesBooking = require('../models/SalesBooking');
const Counter = require('../models/Counter');
const { POPULATE_SELLER, istToday, cleanPhone, safeUrl, toTemplate, ping, monthOrNow } = require('../utils/salesmanBooking');

const MAX_PER_DAY = () => Number(process.env.MAX_BOOKINGS_PER_DAY) || 3;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const num = (v) => (v === '' || v === undefined || v === null ? 0 : Number(v));
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/* ───────────── auth ───────────── */
exports.login = async (req, res) => {
  try {
    const username = String(req.body.username || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (!username || !password) {
      return res.status(400).json({ success: false, message: 'Enter your User ID and password.' });
    }
    const s = await Salesman.findOne({ username }).select('+passwordHash');
    const ok = s && s.active && (await bcrypt.compare(password, s.passwordHash));
    if (!ok) return res.status(401).json({ success: false, message: 'Wrong User ID or password.' });

    s.lastLoginAt = new Date();
    await s.save();

    const token = jwt.sign({ id: s._id, role: 'salesman', tv: s.tokenVersion }, process.env.SALESMAN_JWT_SECRET, {
      expiresIn: '7d',
    });
    res.json({ success: true, token, salesman: { _id: s._id, name: s.name, username: s.username } });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Login failed.' });
  }
};

exports.me = (req, res) => {
  const s = req.salesman;
  res.json({ success: true, salesman: { _id: s._id, name: s.name, username: s.username, phone: s.phone } });
};

/* ───────────── bookings ───────────── */
exports.createBooking = async (req, res) => {
  try {
    const b = req.body || {};
    const customerName = String(b.customerName || '').trim();
    const customerPhone = cleanPhone(b.customerPhone);
    const customerWhatsapp = b.customerWhatsapp ? cleanPhone(b.customerWhatsapp) : customerPhone;
    const eventDate = String(b.eventDate || '').trim();
    const totalBudget = num(b.totalBudget);
    const advanceReceived = num(b.advanceReceived);

    if (!customerName) return res.status(400).json({ success: false, message: 'Customer name is required.' });
    if (!customerPhone) return res.status(400).json({ success: false, message: 'Enter a valid 10-digit phone number.' });
    if (b.customerWhatsapp && !customerWhatsapp) {
      return res.status(400).json({ success: false, message: 'WhatsApp number is not valid.' });
    }
    if (!DATE_RE.test(eventDate)) return res.status(400).json({ success: false, message: 'Pick the event date.' });
    if (eventDate < istToday()) return res.status(400).json({ success: false, message: 'Event date cannot be in the past.' });
    if (!Number.isFinite(totalBudget) || totalBudget < 0) return res.status(400).json({ success: false, message: 'Enter a valid total budget.' });
    if (!Number.isFinite(advanceReceived) || advanceReceived < 0) return res.status(400).json({ success: false, message: 'Enter a valid advance amount.' });
    if (advanceReceived > totalBudget) return res.status(400).json({ success: false, message: 'Advance cannot be more than the total budget.' });
    if (b.locationUrl && !safeUrl(b.locationUrl)) {
      return res.status(400).json({ success: false, message: 'Location link must start with http:// or https://' });
    }

    // Is that date already full?
    const taken = await SalesBooking.countDocuments({ eventDate, status: { $ne: 'Cancelled' } });
    if (taken >= MAX_PER_DAY() && String(b.force) !== 'true') {
      return res.status(409).json({
        success: false,
        code: 'DAY_FULL',
        message: `${eventDate} already has ${taken} bookings (limit ${MAX_PER_DAY()}).`,
      });
    }

    let seq;
    try {
      seq = await Counter.getNextSequence('salesmanBooking');
    } catch {
      seq = Date.now();
    }

    const booking = await SalesBooking.create({
      bookingCode: `DB-${String(seq).padStart(4, '0')}`,
      customerName,
      customerPhone,
      customerWhatsapp,
      eventDate,
      eventTime: String(b.eventTime || '').trim(),
      locationText: String(b.locationText || '').trim(),
      locationUrl: safeUrl(b.locationUrl),
      decorationDetails: String(b.decorationDetails || '').trim(),
      balloonColours: String(b.balloonColours || '').trim(),
      otherChanges: String(b.otherChanges || '').trim(),
      referenceImage: req.file ? `/decoryy/data/salesman-bookings/${req.file.filename}` : '',
      totalBudget,
      advanceReceived,
      paymentMode: ['UPI', 'Cash', 'Other'].includes(b.paymentMode) ? b.paymentMode : 'Cash',
      createdBy: req.salesman._id,
      history: [{ action: 'created', by: 'salesman', byName: req.salesman.name }],
    });

    ping(req, 'created', booking._id);
    res.status(201).json({ success: true, booking: toTemplate(booking) });
  } catch (e) {
    const status = e.name === 'ValidationError' ? 400 : 500;
    res.status(status).json({ success: false, message: e.message || 'Could not save booking.' });
  }
};

exports.listMyBookings = async (req, res) => {
  try {
    const { status, month, q, upcoming } = req.query;
    const filter = { createdBy: req.salesman._id };
    if (['Confirmed', 'Completed', 'Cancelled'].includes(status)) filter.status = status;
    if (/^\d{4}-\d{2}$/.test(String(month || ''))) filter.eventDate = new RegExp(`^${month}`);
    if (upcoming === 'true') filter.eventDate = { $gte: istToday() };
    if (q) {
      const rx = new RegExp(esc(String(q).trim()), 'i');
      filter.$or = [{ customerName: rx }, { customerPhone: rx }, { bookingCode: rx }];
    }
    const rows = await SalesBooking.find(filter)
      .populate('assignedTo', POPULATE_SELLER)
      .sort(upcoming === 'true' ? { eventDate: 1 } : { eventDate: -1, createdAt: -1 })
      .limit(300);
    res.json({ success: true, bookings: rows.map(toTemplate) });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Could not load bookings.' });
  }
};

const loadOwn = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ success: false, message: 'Invalid booking id.' });
    return null;
  }
  const b = await SalesBooking.findOne({ _id: req.params.id, createdBy: req.salesman._id });
  if (!b) res.status(404).json({ success: false, message: 'Booking not found.' });
  return b;
};

exports.getBooking = async (req, res) => {
  try {
    const b = await loadOwn(req, res);
    if (!b) return;
    await b.populate('assignedTo', POPULATE_SELLER);
    res.json({ success: true, booking: toTemplate(b) });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Could not load booking.' });
  }
};

// Update advance / mode after the booking was created
exports.updatePayment = async (req, res) => {
  try {
    const b = await loadOwn(req, res);
    if (!b) return;
    if (b.status === 'Cancelled') return res.status(400).json({ success: false, message: 'Cancelled bookings cannot be edited.' });

    const advance = num(req.body.advanceReceived);
    if (!Number.isFinite(advance) || advance < 0) return res.status(400).json({ success: false, message: 'Enter a valid amount.' });
    if (advance > b.totalBudget) return res.status(400).json({ success: false, message: 'Advance cannot be more than the total budget.' });

    b.advanceReceived = advance;
    if (['UPI', 'Cash', 'Other'].includes(req.body.paymentMode)) b.paymentMode = req.body.paymentMode;
    b.history.push({ action: 'payment_updated', by: 'salesman', byName: req.salesman.name, note: `Advance now ₹${advance}` });
    await b.save();
    await b.populate('assignedTo', POPULATE_SELLER);

    ping(req, 'updated', b._id);
    res.json({ success: true, booking: toTemplate(b) });
  } catch (e) {
    res.status(400).json({ success: false, message: e.message });
  }
};

// Cancel: status flips to Cancelled, the record and history stay forever
exports.cancelBooking = async (req, res) => {
  try {
    const b = await loadOwn(req, res);
    if (!b) return;
    if (b.status === 'Cancelled') return res.status(400).json({ success: false, message: 'Already cancelled.' });
    if (b.status === 'Completed') return res.status(400).json({ success: false, message: 'A completed booking cannot be cancelled.' });

    const reason = String(req.body.reason || '').trim().slice(0, 500);
    b.status = 'Cancelled';
    b.cancelledAt = new Date();
    b.cancelReason = reason;
    b.cancelledBy = `salesman:${req.salesman.name}`;
    b.history.push({ action: 'cancelled', by: 'salesman', byName: req.salesman.name, note: reason });
    await b.save();
    await b.populate('assignedTo', POPULATE_SELLER);

    ping(req, 'cancelled', b._id);
    res.json({ success: true, booking: toTemplate(b) });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Could not cancel booking.' });
  }
};

/* ───────────── availability (all salesmen's bookings, minimal info) ───────────── */
exports.availability = async (req, res) => {
  try {
    const month = monthOrNow(req.query.month);
    const rows = await SalesBooking.find({ eventDate: new RegExp(`^${month}`), status: { $ne: 'Cancelled' } })
      .populate('assignedTo', 'name')
      .populate('createdBy', 'name')
      .select('bookingCode customerName eventDate eventTime locationText status assignedTo createdBy')
      .sort({ eventDate: 1, eventTime: 1 });

    const max = MAX_PER_DAY();
    const days = {};
    rows.forEach((r) => {
      const d = (days[r.eventDate] = days[r.eventDate] || { date: r.eventDate, count: 0, isFull: false, bookings: [] });
      d.count += 1;
      d.bookings.push({
        _id: r._id,
        bookingCode: r.bookingCode,
        customerName: r.customerName,
        eventTime: r.eventTime,
        locationText: r.locationText,
        status: r.status,
        team: r.assignedTo ? r.assignedTo.name : null,
        salesman: r.createdBy ? r.createdBy.name : null,
      });
    });
    Object.values(days).forEach((d) => (d.isFull = d.count >= max));
    res.json({ success: true, month, maxPerDay: max, days: Object.values(days) });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Could not load availability.' });
  }
};

/* ───────────── my monthly performance ───────────── */
exports.myPerformance = async (req, res) => {
  try {
    const month = monthOrNow(req.query.month);
    const rows = await SalesBooking.aggregate([
      { $match: { createdBy: req.salesman._id, eventDate: new RegExp(`^${month}`) } },
      { $group: { _id: '$status', count: { $sum: 1 }, value: { $sum: '$totalBudget' } } },
    ]);
    const by = Object.fromEntries(rows.map((r) => [r._id, r]));
    const total = rows.reduce((n, r) => n + r.count, 0);
    res.json({
      success: true,
      month,
      total,
      confirmed: by.Confirmed?.count || 0,
      completed: by.Completed?.count || 0,
      cancelled: by.Cancelled?.count || 0,
      completedValue: by.Completed?.value || 0,
    });
  } catch (e) {
    res.status(500).json({ success: false, message: 'Could not load performance.' });
  }
};

