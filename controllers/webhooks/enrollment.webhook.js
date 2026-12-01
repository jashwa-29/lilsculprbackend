const Student = require('../../models/student.model');
const FeeRecord = require('../../models/FeeRecord.model');
const FlexiBatch = require('../../models/FlexiBatch.model');
const emailService = require('../../services/email.service');

const getCurrentMonthYear = () => {
  const d = new Date();
  return d.toLocaleString('en-IN', { month: 'long', year: 'numeric' });
};

/**
 * Idempotent finaliser for a captured enrollment payment.
 *
 * Both the webhook AND the `/api/enrollment/submit` safety-net call this.
 * An atomic findOneAndUpdate ensures only the first caller performs the writes + emails.
 */
exports.finalizeEnrollmentPayment = async (student, payment, source = 'webhook') => {
  if (!student || !payment) return false;

  const feeStartMonth = student.feeStartMonth || getCurrentMonthYear();
  const feeStartDate = student.feeStartDate || new Date();

  const updatedStudent = await Student.findOneAndUpdate(
    { _id: student._id, paymentStatus: { $ne: 'Completed' } },
    {
      $set: {
        paymentStatus: 'Completed',
        paymentMethod: 'Razorpay',
        razorpayPaymentId: payment.id,
        feeCoverage: 'first_month',
        feeStartMonth,
        feeStartDate,
      },
    },
    { new: true }
  );

  if (!updatedStudent) {
    console.log(`ℹ️ Enrollment ${source}: ${student.enrollmentId} already completed — skip`);
    return false;
  }

  // First-month fee record → Paid
  const monthYear = updatedStudent.feeStartMonth || getCurrentMonthYear();
  const [month, year] = monthYear.split(' ');
  const baseFee = updatedStudent.classType === 'offline' ? 2500 : 2200;
  const totalAmount = updatedStudent.kitOptIn ? baseFee + 2000 : baseFee;

  await FeeRecord.findOneAndUpdate(
    { studentId: student._id, month, year: Number(year) },
    {
      $set: {
        studentId: student._id,
        enrollmentId: student.enrollmentId,
        childName: student.childName,
        parentName: student.parentName,
        email: student.email,
        contact1: student.contact1,
        month,
        year: Number(year),
        amount: totalAmount,
        status: 'Paid',
        paymentMethod: 'Razorpay',
        paidAt: new Date(),
        razorpayOrderId: payment.order_id,
        razorpayPaymentId: payment.id,
        notes: `First month fee paid via ${source} (${payment.id})`,
      },
    },
    { upsert: true, new: true }
  );

  console.log(`✅ Enrollment ${source}: ${student.enrollmentId} → Completed, first-month fee Paid`);

  // Welcome / confirmation email
  try {
    const flexiBatch = student.isFlexiBatch
      ? await FlexiBatch.findOne({ studentId: student._id })
      : null;

    if (flexiBatch) {
      await emailService.sendFlexiBatchConfirmation(student, flexiBatch);
    } else if (student.email) {
      // Inline welcome email — use same transporter as enrollment.controller.js
      const nodemailer = require('nodemailer');
      const transporter = nodemailer.createTransport({
        host: process.env.EMAIL_HOST,
        port: process.env.EMAIL_PORT,
        secure: false,
        auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS },
      });
      await transporter.sendMail({
        from: `Lil Sculpr <${process.env.EMAIL_FROM}>`,
        to: student.email,
        subject: 'Welcome to Lil Sculpr Clay Modelling Academy! 🎉',
        html: `
          <div style="font-family: sans-serif; max-width: 600px; margin: auto;">
            <h2>Welcome to Lil Sculpr!</h2>
            <p>Dear ${student.parentName},</p>
            <p>We have successfully received the enrollment for <strong>${student.childName}</strong>.</p>
            <p><strong>Enrollment ID:</strong> ${student.enrollmentId}</p>
            <p><strong>Payment ID:</strong> ${payment.id}</p>
            <p><strong>Class Type:</strong> ${student.classType === 'offline' ? 'Offline (Chennai)' : 'Online (Live)'}</p>
            <p><strong>Batch:</strong> ${student.dayId} - ${student.time}</p>
            <p><strong>Amount:</strong> ₹${totalAmount}</p>
            <p>Our team will reach out on WhatsApp within 24 hours.</p>
            <p>Warm regards,<br/><strong>Lil Sculpr Academy</strong></p>
          </div>
        `,
      });
    }
  } catch (e) {
    console.warn(`⚠️ Enrollment ${source}: email failed:`, e.message);
  }

  return true;
};

exports.handle = async (eventType, payment) => {
  const orderId = payment.order_id;
  if (!orderId) {
    console.warn('⚠️ Enrollment webhook: missing order_id');
    return;
  }

  const student = await Student.findOne({ razorpayOrderId: orderId });
  if (!student) {
    // Browser /api/enrollment/submit may not have created the Student yet.
    // Return 200 immediately so Razorpay doesn't time out; submit() reconciles via payments.fetch().
    console.warn(`ℹ️ Enrollment webhook: student not created yet for order ${orderId} — submit() will reconcile`);
    return;
  }

  // ─────────────────────────────────────────────────────
  // payment.captured → mark Paid + create first-month fee record
  // ─────────────────────────────────────────────────────
  if (eventType === 'payment.captured') {
    await exports.finalizeEnrollmentPayment(student, payment, 'webhook');
    return;
  }

  // ─────────────────────────────────────────────────────
  // payment.failed → mark Failed
  // ─────────────────────────────────────────────────────
  if (eventType === 'payment.failed') {
    if (student.paymentStatus === 'Completed') {
      console.warn(`⚠️ Enrollment webhook: ${student.enrollmentId} failed event after paid. Ignoring.`);
      return;
    }
    student.paymentStatus = 'Failed';
    await student.save();
    console.log(`❌ Enrollment webhook: ${student.enrollmentId} FAILED`);
    return;
  }

  // ─────────────────────────────────────────────────────
  // payment.refunded → revert to pending
  // ─────────────────────────────────────────────────────
  if (eventType === 'payment.refunded') {
    student.paymentStatus = 'Failed';
    student.feeCoverage = 'pending_first_month';
    await student.save();

    const monthYear = student.feeStartMonth || getCurrentMonthYear();
    const [month, year] = monthYear.split(' ');
    await FeeRecord.updateOne(
      { studentId: student._id, month, year: Number(year) },
      { $set: { status: 'Pending', paidAt: null, razorpayPaymentId: null } }
    );

    console.log(`↩️ Enrollment webhook: ${student.enrollmentId} REFUNDED`);
    return;
  }
};
