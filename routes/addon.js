// routes/addonRoutes.js   (mounted at /api/addons)
const express = require('express');
const router = express.Router();
const multer = require('multer');
const { CloudinaryStorage } = require('multer-storage-cloudinary');
const cloudinary = require('../config/cloudinary');
const addonController = require('../controllers/addonController');
const { auth } = require('../middleware/auth');

const storage = new CloudinaryStorage({
  cloudinary,
  params: {
    folder: 'decoryy/addons',
    allowed_formats: ['jpg', 'jpeg', 'png', 'gif', 'webp'],
    public_id: () => 'addon-' + Date.now() + '-' + Math.round(Math.random() * 1e9)
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) =>
    file.mimetype.startsWith('image/') ? cb(null, true) : cb(new Error('Only image files are allowed!'), false)
});

// 🚨 Static routes must come BEFORE '/:id'

// ---- Public storefront ----
router.get('/for-product/:productId', addonController.getAddonsForProduct);   // product page
router.post('/for-products', addonController.getAddonsForProducts);           // checkout / cart

// ---- Image upload (protected) ----
router.post('/upload', auth, upload.single('image'), (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'No image file provided' });
    res.status(200).json({ success: true, imageUrl: req.file.path });
  } catch (error) {
    console.error('Error uploading image:', error);
    res.status(500).json({ success: false, message: 'Failed to upload image', error: error.message });
  }
});

// ---- Admin bulk tool (protected) ----
router.post('/bulk-assign', auth, addonController.bulkAssign);

// ---- Public list / detail ----
router.get('/', addonController.getAllAddons);
router.get('/:id', addonController.getAddonById);

// ---- Admin CRUD (protected) ----
router.post('/', auth, addonController.createAddon);
router.put('/:id', auth, addonController.updateAddon);
router.delete('/:id', auth, addonController.deleteAddon);
router.patch('/:id/toggle-status', auth, addonController.toggleAddonStatus);

module.exports = router;