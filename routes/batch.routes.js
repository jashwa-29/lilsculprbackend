const express = require('express');
const router = express.Router();
const { protect, optionalAdmin } = require('../middleware/auth.middleware');
const batchController = require('../controllers/batch.controller');
const flexiBatchController = require('../controllers/flexiBatch.controller');

// Get all batches (including flexi). Public for the enrolment form, which only
// needs seat counts: student details are included for logged-in admins only.
router.get('/', optionalAdmin, batchController.getAllBatches);

// Get flexi-batches only
router.get('/flexi', protect, flexiBatchController.getAllFlexiBatches);

// Create a new batch
router.post('/', protect, batchController.createBatch);

// Complete a batch and advance students
router.post('/:id/complete', protect, batchController.completeBatch);

// Get student batch info
router.get('/student/:studentId', protect, batchController.getStudentBatchInfo);

// Delete all batches
router.delete('/all', protect, batchController.deleteAllBatches);

// Trigger seed batches script
router.post('/seed', protect, batchController.seedBatchesHandler);

// Delete specific batch
router.delete('/:id', protect, batchController.deleteBatch);

// Edit specific batch
router.put('/:id', protect, batchController.editBatch);

module.exports = router;
