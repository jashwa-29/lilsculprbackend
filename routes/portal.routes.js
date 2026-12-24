const express = require('express');
const router = express.Router();
const portalController = require('../controllers/portal.controller');
const { protectParent } = require('../middleware/portalAuth.middleware');
const { loginLimiter } = require('../middleware/rateLimit.middleware');

const ownStudentParam = protectParent((req) => req.params.id);
const ownStudentBody = protectParent((req) => req.body?.studentId);

// Parent login
router.post('/login', loginLimiter, portalController.login);

// Parent dashboard (parent token, own child only)
router.get('/dashboard/:id', ownStudentParam, portalController.getDashboard);

// Available batches for compensation
router.get('/available-batches', portalController.getAvailableBatches);

// Book a make-up class
router.post('/book-compensation', ownStudentBody, portalController.bookCompensation);

// Get token details
router.get('/tokens/:id', ownStudentParam, portalController.getTokenDetails);

// Update date of birth
router.put('/update-dob/:id', ownStudentParam, portalController.updateDateOfBirth);

module.exports = router;
