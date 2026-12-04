const express = require('express');
const { auth: adminAuth } = require('../middleware/auth');
const c = require('../controllers/adminSalesmanController');

const router = express.Router();
router.use(adminAuth);

router.get('/salesmen', c.listSalesmen);
router.post('/salesmen', c.createSalesman);
router.patch('/salesmen/:id', c.updateSalesman);

router.get('/bookings', c.listBookings);
router.get('/ground-team', c.groundTeam);
router.patch('/bookings/:id/assign', c.assign);
router.patch('/bookings/:id/complete', c.complete);
router.patch('/bookings/:id/cancel', c.cancel);

router.get('/performance', c.performance);

module.exports = router;