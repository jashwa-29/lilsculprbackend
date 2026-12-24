const express = require('express');
const router = express.Router();
const feePaymentController = require('../controllers/feePayment.controller');
const { protect } = require('../middleware/auth.middleware');
const { loginLimiter } = require('../middleware/rateLimit.middleware');

// Public routes (for parents)
router.post('/student-details', loginLimiter, feePaymentController.getStudentForFeePayment);
router.post('/create-order', feePaymentController.createFeePaymentOrder);
router.post('/verify', feePaymentController.verifyFeePayment);

// Protected routes (admin only)
router.get('/history/:studentId', protect, feePaymentController.getFeeHistory);
router.get('/summary', protect, feePaymentController.getPaymentSummary);
router.get('/revenue/detailed', protect, feePaymentController.getDetailedRevenue);

router.get('/all', protect, feePaymentController.getAllFeeRecords);
router.delete('/:id', protect, feePaymentController.deleteFeeRecord);

module.exports = router;
