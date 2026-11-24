// routes/addonCategoryRoutes.js   (mount in server.js: app.use('/api/addon-categories', require('./routes/addonCategoryRoutes')))
const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/addonCategoryController');
const { auth } = require('../middleware/auth');

router.get('/', ctrl.getAll);                 // public (admin + storefront)
router.post('/', auth, ctrl.create);
router.put('/:id', auth, ctrl.update);
router.delete('/:id', auth, ctrl.remove);

module.exports = router;