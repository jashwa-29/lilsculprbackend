const Student = require('../../models/student.model');
const FeeRecord = require('../../models/FeeRecord.model');
const emailService = require('../../services/email.service');
const { syncStudentPaymentStatus } = require('../../services/syncFeeStatus.service');

exports.handle = async (eventType, payment) => {
  const notes = payment.notes || {};
  const studentId = notes.studentId;
  const month = notes.month;
  const year = notes.year ? Number(notes.year) : null;

  if (!studentId || !month || !year) {
    console.warn('⚠️ Fee webhook: missing notes (studentId/month/year)', notes);
    return;
  }

  const student = await Student.findById(studentId);
  if (!student) {
    console.warn(`⚠️ Fee webhook: student not found: ${studentId}`);
    return;
  }

  // ─────────────────────────────────────────────────────
  // payment.captured → FeeRecord Paid + sync student
  // ─────────────────────────────────────────────────────
  if (eventType === 'payment.captured') {
    const amountRupees = payment.amount / 100;
    const feeData = {
      studentId: student._id,
      enrollmentId: student.enrollmentId,
      childName: student.childName,
      parentName: student.parentName,
      email: student.email,
      contact1: student.contact1,
      month,
      year,
      amount: amountRupees,
      status: 'Paid',
      paymentMethod: 'Razorpay',
      paidAt: new Date(),
      razorpayOrderId: payment.order_id,
      razorpayPaymentId: payment.id,
      notes: `Paid via Razorpay webhook - ${payment.id}`,
    };

    // Atomically transition an existing Pending record to Paid
    let feeRecord = await FeeRecord.findOneAndUpdate(
      { studentId, month, year, status: { $ne: 'Paid' } },
      { $set: feeData },
      { new: true }
    );

    if (!feeRecord) {
      const existing = await FeeRecord.findOne({ studentId, month, year });
      if (existing && existing.status === 'Paid') {
        console.log(`ℹ️ Fee webhook: ${student.enrollmentId} ${month}/${year} already paid — skip`);
        return;
      }
      try {
        feeRecord = await FeeRecord.create(feeData);
      } catch (err) {
        if (err.code === 11000) {
          console.log(`ℹ️ Fee webhook: ${student.enrollmentId} ${month}/${year} already paid (concurrent) — skip`);
          return;
        }
        throw err;
      }
    }

    await syncStudentPaymentStatus(studentId);

    // If this was the outstanding first month, promote the coverage flag
    const now = new Date();
    const currentMonth = now.toLocaleString('en-IN', { month: 'long' });
    const currentYear = now.getFullYear();
    if (
      month === currentMonth &&
      year === currentYear &&
      student.feeCoverage === 'pending_first_month'
    ) {
      student.feeCoverage = 'first_month';
      await student.save();
    }

    console.log(`✅ Fee webhook: ${student.enrollmentId} ${month}/${year} → PAID (₹${amountRupees})`);

    try {
      await emailService.sendFeePaymentConfirmation(student, feeRecord);
    } catch (e) {
      console.warn('⚠️ Fee webhook: email failed:', e.message);
    }
    return;
  }

  // ─────────────────────────────────────────────────────
  // payment.failed → no DB change (FeeRecord remains Pending)
  // ─────────────────────────────────────────────────────
  if (eventType === 'payment.failed') {
    console.log(`❌ Fee webhook: ${student.enrollmentId} ${month}/${year} FAILED`);
    return;
  }

  // ─────────────────────────────────────────────────────
  // payment.refunded → revert FeeRecord to Pending
  // ─────────────────────────────────────────────────────
  if (eventType === 'payment.refunded') {
    await FeeRecord.updateOne(
      { studentId, month, year },
      {
        $set: {
          status: 'Pending',
          paidAt: null,
          razorpayPaymentId: null,
          notes: `Refunded via webhook - ${payment.id}`,
        },
      }
    );
    await syncStudentPaymentStatus(studentId);
    console.log(`↩️ Fee webhook: ${student.enrollmentId} ${month}/${year} REFUNDED`);
    return;
  }
};
