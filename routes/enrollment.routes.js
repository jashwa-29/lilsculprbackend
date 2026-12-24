const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/auth.middleware');
const upload = require('../middleware/upload');
const enrollmentController = require('../controllers/enrollment.controller');

// Create Razorpay Order
router.post('/create-order', enrollmentController.createOrder);

// Submit form data with uploaded photo
router.post('/submit', upload.single('photo'), enrollmentController.submitEnrollment);

// Admin: Manual enrollment (offline payment, no Razorpay)
router.post('/manual', protect, upload.single('photo'), enrollmentController.manualEnrollment);

// Admin: Get all students
router.get('/students', protect, enrollmentController.getStudents);

// Public: light-weight payment status endpoint (used by the website to poll
// until the Razorpay webhook confirms the enrollment payment)
router.get('/payment-status/:id', enrollmentController.getPaymentStatus);

// Admin: Update student status
router.put('/students/:id', protect, enrollmentController.updateStudent);

// Admin: Update student level
router.put('/students/:id/level', protect, enrollmentController.updateStudentLevel);

// Admin: Delete student
router.delete('/students/:id', protect, enrollmentController.deleteStudent);

// Fee Tracking: Get all fee records for a student
router.get('/students/:id/fees', protect, enrollmentController.getStudentFees);

// Fee Tracking: Create or update a fee record for a student
router.post('/students/:id/fees', protect, enrollmentController.upsertStudentFee);

// Fee Tracking: Revenue overview across all students
router.get('/fees/overview', protect, enrollmentController.getFeesOverview);

// Fee Tracking: Get all fee records for a specific month and year
router.get('/fees/month/:month/:year', protect, enrollmentController.getAllFeesForMonth);

// Attendance Tracking
router.get('/attendance', protect, enrollmentController.getAttendance);
router.post('/attendance', protect, enrollmentController.updateAttendance);

// Compensation Tracking (Admin)
router.get('/compensations', protect, enrollmentController.getCompensations);
router.get('/compensations/admin', protect, enrollmentController.getAllCompensationsAdmin);
router.get('/compensations/stats', protect, enrollmentController.getCompensationStats);
router.post('/compensations/manual', protect, enrollmentController.createManualCompensation);
router.put('/compensations/:id', protect, enrollmentController.updateCompensationStatus);

// Config: Get batches (with dynamic slot counts)
router.get('/batches', enrollmentController.getBatches);

// Admin: Update batches
router.put('/batches', protect, enrollmentController.updateBatches);

module.exports = router;