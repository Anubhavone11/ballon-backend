const bcrypt = require('bcryptjs');
const VendorAccount = require('../models/VendorAccount');
const Seller = require('../models/Seller');
const { signVendorToken } = require('../middleware/vendorAuth');

const publicVendor = (account, seller) => ({
  id: account._id,
  sellerId: account.seller,
  username: account.username,
  name: seller?.name || account.username,
  city: seller?.city || '',
});

exports.login = async (req, res) => {
  try {
    const username = String(req.body?.username || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!username || !password) {
      return res.status(400).json({ message: 'Username and password are required.' });
    }

    const account = await VendorAccount.findOne({ username });
    const ok = account ? await bcrypt.compare(password, account.password) : false;
    if (!account || !ok) {
      return res.status(401).json({ message: 'Invalid username or password.' });
    }
    if (!account.isActive) {
      return res.status(403).json({ message: 'Your login is disabled. Contact admin.' });
    }
    const seller = await Seller.findById(account.seller).select('name city blocked').lean();
    if (!seller || seller.blocked) {
      return res.status(403).json({ message: 'Your account is blocked. Contact admin.' });
    }

    account.lastLoginAt = new Date();
    await account.save();

    return res.json({ success: true, token: signVendorToken(account), vendor: publicVendor(account, seller) });
  } catch (err) {
    console.error('vendor portal login error:', err);
    return res.status(500).json({ message: 'Server error.' });
  }
};

exports.me = async (req, res) => {
  try {
    const [account, seller] = await Promise.all([
      VendorAccount.findById(req.vendor.accountId).select('seller username').lean(),
      Seller.findById(req.vendor.sellerId).select('name city').lean(),
    ]);
    if (!account) return res.status(401).json({ message: 'Session expired.' });
    return res.json({ success: true, vendor: publicVendor(account, seller) });
  } catch (err) {
    console.error('vendor portal me error:', err);
    return res.status(500).json({ message: 'Server error.' });
  }
};

exports.changePassword = async (req, res) => {
  try {
    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '');
    if (newPassword.length < 8) {
      return res.status(400).json({ message: 'New password must be at least 8 characters.' });
    }
    const account = await VendorAccount.findById(req.vendor.accountId);
    if (!account || !(await bcrypt.compare(currentPassword, account.password))) {
      return res.status(401).json({ message: 'Current password is incorrect.' });
    }
    account.password = await bcrypt.hash(newPassword, 10);
    account.tokenVersion += 1; // logs out other devices
    await account.save();
    return res.json({ success: true, message: 'Password updated.', token: signVendorToken(account) });
  } catch (err) {
    console.error('vendor portal changePassword error:', err);
    return res.status(500).json({ message: 'Server error.' });
  }
};