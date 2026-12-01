const express = require('express');
const router = express.Router();
const cartController = require('../controllers/cart.controller');
const orderController = require('../controllers/order.controller');
const deliveryController = require('../controllers/delivery.controller');
const { protectCustomer } = require('../middleware/customerAuth.middleware');
const { protect } = require('../middleware/auth.middleware');

// Delivery estimates (public config + authenticated cart quote)
router.get('/delivery/config', deliveryController.getPublicConfig);
router.post('/delivery/quote', protectCustomer, deliveryController.getCartQuote);

// Cart
router.get('/cart', protectCustomer, cartController.getCart);
router.post('/cart/add', protectCustomer, cartController.addToCart);
router.put('/cart/update', protectCustomer, cartController.updateCartItem);
router.delete('/cart/remove/:itemId', protectCustomer, cartController.removeCartItem);
router.delete('/cart/clear', protectCustomer, cartController.clearCart);

// Orders
router.post('/orders', protectCustomer, orderController.createOrder);
router.get('/orders', protectCustomer, orderController.listOrders);
router.get('/orders/:orderId', protectCustomer, orderController.getOrder);
router.get('/orders/:orderId/status', protectCustomer, orderController.getOrderStatus);
router.post('/orders/:orderId/pay', protectCustomer, orderController.createPaymentOrder);
router.post('/orders/:orderId/verify', protectCustomer, orderController.verifyPayment);
router.put('/orders/:orderId/cancel', protectCustomer, orderController.cancelOrder);

// Admin Orders
router.get('/admin/orders', protect, orderController.adminListOrders);
router.get('/admin/orders/:orderId', protect, orderController.adminGetOrder);
router.put('/admin/orders/:orderId/status', protect, orderController.adminUpdateOrderStatus);

module.exports = router;
