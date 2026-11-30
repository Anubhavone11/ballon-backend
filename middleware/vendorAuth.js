const jwt = require('jsonwebtoken');
const VendorAccount = require('../models/VendorAccount');
const Seller = require('../models/Seller');

// Different secret + no "role"/"isAdmin" claim: a vendor token can never pass admin middleware.
const getSecret = () => {
  const s = process.env.VENDOR_JWT_SECRET || (process.env.JWT_SECRET ? `${process.env.JWT_SECRET}:vendor` : null);
  if (!s) throw new Error('Set VENDOR_JWT_SECRET (or JWT_SECRET) in the environment.');
  return s;
};

const signVendorToken = (account) =>
  jwt.sign(
    { vid: String(account._id), sid: String(account.seller), tv: account.tokenVersion || 0, type: 'vendor' },
    getSecret(),
    { expiresIn: process.env.VENDOR_JWT_EXPIRES || '7d' }
  );

const authenticateVendor = async (req, res, next) => {
  try {
    const header = req.headers['authorization'];
    const token = header && header.split(' ')[1];
    if (!token) return res.status(401).json({ message: 'Please log in.' });

    let decoded;
    try {
      decoded = jwt.verify(token, getSecret());
    } catch (e) {
      return res.status(401).json({ message: 'Session expired. Please log in again.' });
    }
    if (decoded.type !== 'vendor') return res.status(403).json({ message: 'Vendor access only.' });

    const account = await VendorAccount.findById(decoded.vid).select('seller isActive tokenVersion username').lean();
    if (!account || !account.isActive || (account.tokenVersion || 0) !== decoded.tv) {
      return res.status(401).json({ message: 'Session expired. Please log in again.' });
    }
    const seller = await Seller.findById(account.seller).select('blocked').lean();
    if (!seller || seller.blocked) return res.status(403).json({ message: 'Your account is blocked. Contact admin.' });

    req.vendor = { accountId: account._id, sellerId: account.seller, username: account.username };
    next();
  } catch (err) {
    console.error('authenticateVendor error:', err);
    res.status(500).json({ message: 'Authentication error.' });
  }
};

module.exports = { authenticateVendor, signVendorToken };