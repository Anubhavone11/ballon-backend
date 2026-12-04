const jwt = require('jsonwebtoken');
const Salesman = require('../models/Salesman');

// Separate secret and type, with no isAdmin/role claim, so it can't pass admin or vendor middleware.
const getSecret = () => {
  const s =
    process.env.SALESMAN_JWT_SECRET ||
    (process.env.JWT_SECRET ? `${process.env.JWT_SECRET}:salesman` : null);
  if (!s) throw new Error('Set SALESMAN_JWT_SECRET (or JWT_SECRET) in the environment.');
  return s;
};

const signSalesmanToken = (salesman) =>
  jwt.sign(
    { sid: String(salesman._id), tv: salesman.tokenVersion || 0, type: 'salesman' },
    getSecret(),
    { expiresIn: process.env.SALESMAN_JWT_EXPIRES || '7d' }
  );

const authenticateSalesman = async (req, res, next) => {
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
    if (decoded.type !== 'salesman') return res.status(403).json({ message: 'Salesman access only.' });

    const s = await Salesman.findById(decoded.sid).select('name username city isActive tokenVersion').lean();
    if (!s || !s.isActive || (s.tokenVersion || 0) !== decoded.tv) {
      return res.status(401).json({ message: 'Session expired. Please log in again.' });
    }
    req.salesman = s;
    next();
  } catch (err) {
    console.error('authenticateSalesman error:', err);
    res.status(500).json({ message: 'Authentication error.' });
  }
};

module.exports = { authenticateSalesman, signSalesmanToken };