const express = require('express');
const router = express.Router();
const { authenticateVendor } = require('../middleware/vendorAuth');
const authCtrl = require('../controllers/vendorPortalAuthController');
const portal = require('../controllers/vendorPortalController');

router.post('/auth/login', authCtrl.login); // rate limited in server.js

router.use(authenticateVendor);
router.get('/auth/me', authCtrl.me);
router.post('/auth/change-password', authCtrl.changePassword);

router.get('/dashboard', portal.dashboard);
router.get('/schedule', portal.schedule);
router.get('/orders', portal.listOrders);
router.get('/orders/:id', portal.getOrder);
router.patch('/orders/:id/status', portal.updateStatus);

module.exports = router;