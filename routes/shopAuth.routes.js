const express = require('express');
const router = express.Router();
const shopAuthController = require('../controllers/shopAuth.controller');
const { protectCustomer } = require('../middleware/customerAuth.middleware');

// Public
router.post('/register', shopAuthController.register);
router.post('/login', shopAuthController.login);

// Protected
router.get('/me', protectCustomer, shopAuthController.getMe);
router.put('/profile', protectCustomer, shopAuthController.updateProfile);
router.post('/addresses', protectCustomer, shopAuthController.addAddress);
router.put('/addresses/:addressId/default', protectCustomer, shopAuthController.setDefaultAddress);
router.delete('/addresses/:addressId', protectCustomer, shopAuthController.deleteAddress);

module.exports = router;
