const express = require('express');
const router = express.Router();
const deliveryController = require('../controllers/delivery.controller');
const { protect } = require('../middleware/auth.middleware');

// All delivery management endpoints are admin-only.
router.use(protect);

router.get('/admin/settings', deliveryController.getAdminSettings);
router.put('/admin/settings', deliveryController.updateAdminSettings);

router.get('/admin/zones', deliveryController.listZones);
router.post('/admin/zones', deliveryController.createZone);
router.put('/admin/zones/:id', deliveryController.updateZone);
router.delete('/admin/zones/:id', deliveryController.deleteZone);

router.post('/admin/preview', deliveryController.previewQuote);

module.exports = router;
