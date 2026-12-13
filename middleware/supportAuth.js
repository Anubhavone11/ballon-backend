const jwt = require('jsonwebtoken');

function verifySupportUser(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;

  if (!token) {
    req.customerId = null; // Guest mode: allowed to browse products/slots/policies
    return next();
  }

  // Try SUPPORT_JWT_SECRET first, fallback to customer JWT_SECRET
  for (const secret of [process.env.SUPPORT_JWT_SECRET, process.env.JWT_SECRET]) {
    try {
      const decoded = jwt.verify(token, secret);
      req.customerId = decoded.id || decoded._id || decoded.userId || null;
      return next();
    } catch (_) {
      // try next secret
    }
  }

  req.customerId = null;
  next();
}

module.exports = { verifySupportUser };