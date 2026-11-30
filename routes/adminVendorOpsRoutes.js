const express = require('express');
const router = express.Router();
const { auth } = require('../middleware/auth'); // <- change to your admin middleware file name
const c = require('../controllers/adminVendorOpsController');

router.use(auth);

// vendor logins
router.get('/accounts', c.listAccounts);
router.post('/accounts', c.createAccount);
router.patch('/accounts/:sellerId', c.updateAccount);
router.delete('/accounts/:sellerId', c.deleteAccount);

// assignments
router.get('/assignments', c.listAssignments);
router.post('/assignments', c.assign);
router.post('/assignments/:id/release', c.release);
router.get('/orders/:orderId/assignment', c.getOrderAssignment);

// availability (static paths first)
router.get('/sellers/available', c.availableSellers);
router.get('/sellers/busy-now', c.busyNow);
router.get('/sellers/:sellerId/availability', c.availability);
router.post('/sellers/:sellerId/free', c.freeSeller);

module.exports = router;