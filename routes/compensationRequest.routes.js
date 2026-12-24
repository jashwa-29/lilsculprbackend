const express = require('express');
const router = express.Router();
const compensationRequestController = require('../controllers/compensationRequest.controller');
const { protect } = require('../middleware/auth.middleware');
const { protectParent } = require('../middleware/portalAuth.middleware');

// Parent portal routes (parent token, own child only)
router.post('/', protectParent((req) => req.body?.studentId), compensationRequestController.createRequest);
router.get('/student/:studentId', protectParent((req) => req.params.studentId), compensationRequestController.getStudentRequests);

// Protected routes (admin only)
router.get('/', protect, compensationRequestController.getAllRequests);
router.get('/stats', protect, compensationRequestController.getRequestStats);
router.get('/:id', protect, compensationRequestController.getRequestById);
router.put('/:id/accept', protect, compensationRequestController.acceptRequest);
router.put('/:id/reject', protect, compensationRequestController.rejectRequest);

module.exports = router;
