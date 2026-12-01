const Student = require('../models/student.model');
const FeeRecord = require('../models/FeeRecord.model');
const Razorpay = require('razorpay');
const crypto = require('crypto');
const emailService = require('../services/email.service');
const { syncStudentPaymentStatus, ensureMonthlyFeeRecords } = require('../services/syncFeeStatus.service');

// Initialize Razorpay
let razorpay;
try {
  razorpay = new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET,
  });
} catch (error) {
  console.warn('⚠️ Razorpay not initialized:', error.message);
}

/**
 * Get student details for fee payment
 * POST /api/fee-payment/student-details
 */
exports.getStudentForFeePayment = async (req, res) => {
  try {
    const { enrollmentId, contact1 } = req.body;

    if (!enrollmentId || !contact1) {
      return res.status(400).json({
        success: false,
        error: 'Enrollment ID and Contact Number are required'
      });
    }

    const normalizedId = enrollmentId.toUpperCase().trim();
    const student = await Student.findOne({
      enrollmentId: normalizedId,
      contact1: contact1.trim()
    });

    if (!student) {
      return res.status(404).json({
        success: false,
        error: 'Student not found. Please check your Enrollment ID and Contact Number.'
      });
    }

    const now = new Date();
    const currentMonth = now.toLocaleString('en-IN', { month: 'long' });
    const currentYear = now.getFullYear();

    const existingFee = await FeeRecord.findOne({
      studentId: student._id,
      month: currentMonth,
      year: currentYear
    });

    const monthlyFee = student.classType === 'offline' ? 2500 : 2200;
    const amount = monthlyFee;

    const isPaid = existingFee && existingFee.status === 'Paid';

    // Get fee history for last 6 months only (performance)
    const feeHistory = await FeeRecord.find({
      studentId: student._id
    })
    .sort({ year: -1, month: -1 })
    .limit(6);

    res.json({
      success: true,
      student: {
        id: student._id,
        childName: student.childName,
        parentName: student.parentName,
        enrollmentId: student.enrollmentId,
        classType: student.classType,
        contact1: student.contact1,
        email: student.email || '',
        batch: `${student.dayId} - ${student.time}`,
        currentLevel: student.currentLevel || 0
      },
      feeDetails: {
        currentMonth,
        currentYear,
        monthlyFee: amount,
        isPaid,
        feeHistory: feeHistory.map(f => ({
          month: f.month,
          year: f.year,
          status: f.status,
          amount: f.amount,
          paidAt: f.paidAt,
          paymentMethod: f.paymentMethod
        }))
      }
    });

  } catch (error) {
    console.error('Get Student For Fee Payment Error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch student details. Please try again.'
    });
  }
};

/**
 * Create Razorpay order for monthly fee
 * POST /api/fee-payment/create-order
 */
exports.createFeePaymentOrder = async (req, res) => {
  try {
    const { studentId, month, year, amount } = req.body;

    if (!studentId || !month || !year || !amount) {
      return res.status(400).json({
        success: false,
        error: 'Student ID, month, year, and amount are required'
      });
    }

    if (!razorpay) {
      return res.status(500).json({
        success: false,
        error: 'Payment service is currently unavailable. Please try again later.'
      });
    }

    const student = await Student.findById(studentId);
    if (!student) {
      return res.status(404).json({
        success: false,
        error: 'Student not found'
      });
    }

    const existingFee = await FeeRecord.findOne({
      studentId,
      month,
      year: Number(year),
      status: 'Paid'
    });

    if (existingFee) {
      return res.status(400).json({
        success: false,
        error: `Fee for ${month} ${year} is already paid`
      });
    }

    const options = {
      amount: amount * 100,
      currency: 'INR',
      receipt: `fee_${student.enrollmentId}_${month}_${year}`,
      notes: {
        flowType: 'fee',               // ⬅️ REQUIRED for webhook routing
        studentId: studentId.toString(),
        enrollmentId: student.enrollmentId,
        childName: student.childName,
        month: month,
        year: String(year)
      }
    };

    const order = await razorpay.orders.create(options);

    res.json({
      success: true,
      order,
      key_id: process.env.RAZORPAY_KEY_ID,
      amount,
      student: {
        id: student._id,
        childName: student.childName,
        enrollmentId: student.enrollmentId
      }
    });

  } catch (error) {
    console.error('Create Fee Payment Order Error:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to create payment order'
    });
  }
};

/**
 * Verify fee payment (signature check only)
 * POST /api/fee-payment/verify
 *
 * ⚠️ This endpoint does NOT write to the FeeRecord collection.
 * The Razorpay webhook (payment.captured) is the single source of truth and
 * performs the DB writes. This endpoint only proves the signature is valid so
 * the client gets instant feedback while it waits for the webhook.
 */
exports.verifyFeePayment = async (req, res) => {
  try {
    const {
      razorpay_payment_id,
      razorpay_order_id,
      razorpay_signature,
      studentId,
      month,
      year,
      amount,
      paymentMethod
    } = req.body;

    if (!razorpay_payment_id || !studentId || !month || !year) {
      return res.status(400).json({
        success: false,
        error: 'Missing required payment details'
      });
    }

    // Verify signature
    const expectedSignature = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(razorpay_order_id + '|' + razorpay_payment_id)
      .digest('hex');

    if (expectedSignature !== razorpay_signature) {
      return res.status(400).json({
        success: false,
        error: 'Invalid payment signature'
      });
    }

    const student = await Student.findById(studentId);
    if (!student) {
      return res.status(404).json({
        success: false,
        error: 'Student not found'
      });
    }

    // ⚠️ Do NOT write to FeeRecord here — the webhook (payment.captured)
    // will handle DB writes. This endpoint is purely a signature check
    // for immediate client feedback.

    res.json({
      success: true,
      message: 'Payment received. Confirming with bank...',
      data: {
        studentId,
        month,
        year,
        amount: Number(amount) || null,
        paymentId: razorpay_payment_id,
        status: 'confirming',
      }
    });

  } catch (error) {
    console.error('Verify Fee Payment Error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to verify payment. Please contact support.'
    });
  }
};

/**
 * Get fee payment history for a student (Admin only)
 * GET /api/fee-payment/history/:studentId
 */
exports.getFeeHistory = async (req, res) => {
  try {
    const { studentId } = req.params;
    const { limit = 12 } = req.query;

    const student = await Student.findById(studentId);
    if (!student) {
      return res.status(404).json({
        success: false,
        error: 'Student not found'
      });
    }

    const fees = await FeeRecord.find({ studentId })
      .sort({ year: -1, month: -1 })
      .limit(parseInt(limit));

    res.json({
      success: true,
      student: {
        childName: student.childName,
        enrollmentId: student.enrollmentId
      },
      fees
    });

  } catch (error) {
    console.error('Get Fee History Error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch fee history'
    });
  }
};

/**
 * Get payment summary for dashboard (Admin only)
 * GET /api/fee-payment/summary
 */
exports.getPaymentSummary = async (req, res) => {
  try {
    const now = new Date();
    const currentMonth = now.toLocaleString('en-IN', { month: 'long' });
    const currentYear = now.getFullYear();

    // Paused students are excluded from fee tracking
    const pausedStudents = await Student.find({
      $or: [{ status: 'paused' }, { enrollmentStatus: 'paused' }]
    }).select('_id').lean();
    const pausedIds = pausedStudents.map((s) => s._id);
    const notPaused = pausedIds.length ? { studentId: { $nin: pausedIds } } : {};

    const currentMonthPaid = await FeeRecord.countDocuments({
      month: currentMonth,
      year: currentYear,
      status: 'Paid',
      ...notPaused
    });
    const currentMonthPending = await FeeRecord.countDocuments({
      month: currentMonth,
      year: currentYear,
      status: 'Pending',
      ...notPaused
    });
    const currentMonthTotal = currentMonthPaid + currentMonthPending;

    const totalPaid = await FeeRecord.countDocuments({ status: 'Paid' });
    const totalPending = await FeeRecord.countDocuments({ status: 'Pending', ...notPaused });
    
    const totalRevenue = await FeeRecord.aggregate([
      { $match: { status: 'Paid' } },
      { $group: { _id: null, total: { $sum: '$amount' } } }
    ]);

    const monthlyTrends = await FeeRecord.aggregate([
      {
        $group: {
          _id: { month: '$month', year: '$year' },
          paid: { $sum: { $cond: [{ $eq: ['$status', 'Paid'] }, 1, 0] } },
          pending: { $sum: { $cond: [{ $eq: ['$status', 'Pending'] }, 1, 0] } },
          revenue: { $sum: { $cond: [{ $eq: ['$status', 'Paid'] }, '$amount', 0] } }
        }
      },
      { $sort: { '_id.year': -1, '_id.month': -1 } },
      { $limit: 6 }
    ]);

    res.json({
      success: true,
      summary: {
        currentMonth: {
          month: currentMonth,
          year: currentYear,
          total: currentMonthTotal,
          paid: currentMonthPaid,
          pending: currentMonthPending,
          collectionRate: currentMonthTotal > 0 ? ((currentMonthPaid / currentMonthTotal) * 100).toFixed(1) + '%' : '0%'
        },
        allTime: {
          totalPaid,
          totalPending,
          totalRevenue: totalRevenue[0]?.total || 0
        },
        monthlyTrends
      }
    });

  } catch (error) {
    console.error('Get Payment Summary Error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch payment summary'
    });
  }
};

/**
 * Get detailed revenue breakdown for admin dashboard
 * GET /api/fee-payment/revenue/detailed
 */
exports.getDetailedRevenue = async (req, res) => {
  try {
    const now = new Date();
    const currentMonthIndex = now.getMonth();

    const { month: reqMonth, year: reqYear } = req.query;
    const selectedMonth = reqMonth || now.toLocaleString('en-IN', { month: 'long' });
    const selectedYear = reqYear ? parseInt(reqYear) : now.getFullYear();

    // Auto-bill any active student missing a record for the selected month
    try {
      await ensureMonthlyFeeRecords({ month: selectedMonth, year: selectedYear });
    } catch (billErr) {
      console.warn('⚠️ Auto-billing skipped for revenue:', billErr.message);
    }

    // ─── SELECTED MONTH SUMMARY ────────────────────────────
    // Paused students are excluded from fee tracking
    const pausedStudents = await Student.find({
      $or: [{ status: 'paused' }, { enrollmentStatus: 'paused' }]
    }).select('_id').lean();
    const pausedIds = pausedStudents.map((s) => s._id);
    const notPaused = pausedIds.length ? { studentId: { $nin: pausedIds } } : {};

    const selectedMonthPaid = await FeeRecord.countDocuments({
      month: selectedMonth,
      year: selectedYear,
      status: 'Paid',
      ...notPaused
    });
    const selectedMonthPending = await FeeRecord.countDocuments({
      month: selectedMonth,
      year: selectedYear,
      status: 'Pending',
      ...notPaused
    });
    const selectedMonthTotal = selectedMonthPaid + selectedMonthPending;

    const selectedMonthRevenue = await FeeRecord.aggregate([
      { $match: { month: selectedMonth, year: selectedYear, status: 'Paid', ...notPaused } },
      { $group: { _id: null, total: { $sum: '$amount' } } }
    ]);

    // Amount still pending for the selected month
    const selectedMonthPendingAmount = await FeeRecord.aggregate([
      { $match: { month: selectedMonth, year: selectedYear, status: 'Pending', ...notPaused } },
      { $group: { _id: null, total: { $sum: '$amount' } } }
    ]);

    // ─── ALL TIME REVENUE ─────────────────────────────────
    const totalRevenue = await FeeRecord.aggregate([
      { $match: { status: 'Paid' } },
      { $group: { _id: null, total: { $sum: '$amount' } } }
    ]);

    // ─── LAST 12 MONTHS TREND (chronological order) ───────
    const monthlyTrends = [];
    for (let i = 11; i >= 0; i--) {
      const d = new Date(now.getFullYear(), currentMonthIndex - i, 1);
      const monthName = d.toLocaleString('en-IN', { month: 'long' });
      const year = d.getFullYear();

      const paid = await FeeRecord.countDocuments({
        month: monthName, year, status: 'Paid'
      });
      const pending = await FeeRecord.countDocuments({
        month: monthName, year, status: 'Pending'
      });
      const revenue = await FeeRecord.aggregate([
        { $match: { month: monthName, year, status: 'Paid' } },
        { $group: { _id: null, total: { $sum: '$amount' } } }
      ]);

      const total = paid + pending;
      monthlyTrends.push({
        month: monthName,
        shortMonth: monthName.substring(0, 3),
        year,
        paid,
        pending,
        total,
        revenue: revenue[0]?.total || 0,
        collectionRate: total > 0 ? Math.round((paid / total) * 100) : 0
      });
    }

    // ─── STUDENT COUNTS ────────────────────────────────────
    const totalStudents = await Student.countDocuments({ status: 'active' });
    const activeStudents = await Student.countDocuments({
      status: 'active',
      enrollmentStatus: { $in: ['active', 'pending'] }
    });

    // ─── AVERAGE FEE PER PAID RECORD ──────────────────────
    const paidAgg = await FeeRecord.aggregate([
      { $match: { status: 'Paid' } },
      { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } }
    ]);
    const avgFee = paidAgg[0]?.count
      ? Math.round(paidAgg[0].total / paidAgg[0].count)
      : 0;

    const selectedMonthAmount = selectedMonthRevenue[0]?.total || 0;
    const selectedMonthPendingAmt = selectedMonthPendingAmount[0]?.total || 0;

    res.json({
      success: true,
      data: {
        selectedMonth: {
          month: selectedMonth,
          year: selectedYear,
          totalStudents: selectedMonthTotal,
          paid: selectedMonthPaid,
          pending: selectedMonthPending,
          revenue: selectedMonthAmount,
          pendingAmount: selectedMonthPendingAmt,
          collectionRate: selectedMonthTotal > 0
            ? Math.round((selectedMonthPaid / selectedMonthTotal) * 100)
            : 0
        },
        allTime: {
          totalRevenue: totalRevenue[0]?.total || 0,
          totalPaidRecords: paidAgg[0]?.count || 0,
          totalPendingRecords: await FeeRecord.countDocuments({ status: 'Pending', ...notPaused }),
          avgFeePerRecord: avgFee
        },
        students: {
          total: totalStudents,
          active: activeStudents
        },
        monthlyTrends,
        timestamp: now.toISOString()
      }
    });

  } catch (error) {
    console.error('Get Detailed Revenue Error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch revenue details'
    });
  }
};

/**
 * Get all fee records
 * GET /api/fee-payment/all
 */
exports.getAllFeeRecords = async (req, res) => {
  try {
    const records = await FeeRecord.find()
      .populate('studentId', 'firstName lastName enrollmentId batch')
      .sort({ createdAt: -1 });

    res.json({
      success: true,
      count: records.length,
      data: records
    });
  } catch (error) {
    console.error('Get All Fee Records Error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch fee records'
    });
  }
};

/**
 * Delete a fee record
 * DELETE /api/fee-payment/:id
 */
exports.deleteFeeRecord = async (req, res) => {
  try {
    const record = await FeeRecord.findById(req.params.id);
    
    if (!record) {
      return res.status(404).json({
        success: false,
        error: 'Fee record not found'
      });
    }

    await FeeRecord.findByIdAndDelete(req.params.id);

    // Sync the student's overall payment status
    await syncStudentPaymentStatus(record.studentId);

    res.json({
      success: true,
      message: 'Fee record deleted successfully'
    });
  } catch (error) {
    console.error('Delete Fee Record Error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to delete fee record'
    });
  }
};
