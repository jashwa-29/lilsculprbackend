const SpecialCourse = require('../../models/SpecialCourse.model');
const SpecialCoursePayment = require('../../models/SpecialCoursePayment.model');
const emailService = require('../../services/email.service');

function formatDateForEmail(date) {
  if (!date) return '';
  try {
    return new Date(date).toLocaleDateString('en-IN', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });
  } catch {
    return '';
  }
}

exports.handle = async (eventType, payment) => {
  const registrationId = payment.notes?.registrationId || payment.receipt;
  if (!registrationId) {
    console.warn('⚠️ Workshop webhook: no registrationId in notes/receipt');
    return;
  }

  const registration = await SpecialCourse.findOne({ registrationId });
  if (!registration) {
    console.warn(`⚠️ Workshop webhook: registration not found: ${registrationId}`);
    return;
  }

  // ─────────────────────────────────────────────────────
  // payment.captured → mark PAID + registered
  // ─────────────────────────────────────────────────────
  if (eventType === 'payment.captured') {
    const amountRupees = payment.amount / 100;
    const paidAt = new Date();

    // Preserve the signature captured by the client-side verify call
    const existingSignature = registration.payment?.razorpay_signature || '';
    const existingOrderId = registration.payment?.razorpay_order_id || '';

    const updatedRegistration = await SpecialCourse.findOneAndUpdate(
      {
        registrationId,
        $or: [
          { payment_status: { $ne: 'paid' } },
          { status: { $ne: 'registered' } },
        ],
      },
      {
        $set: {
          status: 'registered',
          payment_status: 'paid',
          payment_confirmed_at: paidAt,
          payment: {
            razorpay_payment_id: payment.id,
            razorpay_order_id: payment.order_id || existingOrderId,
            razorpay_signature: existingSignature,
            amount: amountRupees,
            currency: payment.currency || 'INR',
            status: 'paid',
            payment_date: paidAt,
            method: payment.method || 'card',
            bank: payment.bank || '',
            wallet: payment.wallet || '',
            vpa: payment.vpa || '',
          },
        },
      },
      { new: true }
    );

    if (!updatedRegistration) {
      console.log(`ℹ️ Workshop webhook: ${registrationId} already paid — skip`);
      return;
    }

    // Payment log (idempotent)
    await SpecialCoursePayment.findOneAndUpdate(
      { razorpay_payment_id: payment.id },
      {
        registrationId,
        razorpay_payment_id: payment.id,
        razorpay_order_id: payment.order_id,
        amount: amountRupees,
        currency: payment.currency || 'INR',
        status: 'captured',
        method: payment.method || 'card',
        bank: payment.bank || '',
        wallet: payment.wallet || '',
        vpa: payment.vpa || '',
        carnivalName: registration.carnivalName,
        source: 'webhook',
        registration_date: registration.selectedDate,
        registration_batch: registration.selectedBatch,
        child_name: registration.childName,
        parent_email: registration.email,
      },
      { upsert: true, new: true }
    );

    console.log(`✅ Workshop webhook: ${registrationId} → PAID (₹${amountRupees})`);

    // Emails (never block webhook response)
    try {
      await emailService.sendRegistrationConfirmation(registration.email, {
        carnivalName: registration.carnivalName,
        parentName: registration.parentName,
        childName: registration.childName,
        batch: registration.selectedBatch,
        batchTime: registration.batchTime,
        date: formatDateForEmail(registration.selectedDate),
        shortDate: formatDateForEmail(registration.selectedDate),
        registrationId: registration.registrationId,
        paymentId: payment.id,
        amount: amountRupees,
        paymentDate: paidAt.toLocaleDateString('en-IN'),
        paymentTime: paidAt.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }),
      });
    } catch (e) {
      console.warn('⚠️ Workshop webhook: parent email failed:', e.message);
    }

    try {
      await emailService.sendAdminNotification(registration);
    } catch (e) {
      console.warn('⚠️ Workshop webhook: admin email failed:', e.message);
    }
    return;
  }

  // ─────────────────────────────────────────────────────
  // payment.failed → revert to pending (allows retry)
  // ─────────────────────────────────────────────────────
  if (eventType === 'payment.failed') {
    if (registration.payment_status === 'paid') {
      console.warn(`⚠️ Workshop webhook: ${registrationId} received failed event but already paid. Ignoring.`);
      return;
    }

    registration.payment_status = 'failed';
    registration.status = 'pending_payment';
    if (registration.payment) registration.payment.status = 'failed';
    await registration.save();

    await SpecialCoursePayment.findOneAndUpdate(
      { razorpay_payment_id: payment.id },
      {
        registrationId,
        razorpay_payment_id: payment.id,
        razorpay_order_id: payment.order_id,
        amount: payment.amount / 100,
        currency: payment.currency || 'INR',
        status: 'failed',
        error_code: payment.error_code,
        error_description: payment.error_description,
        webhook_data: payment,
      },
      { upsert: true, new: true }
    );

    console.log(`❌ Workshop webhook: ${registrationId} FAILED`);
    return;
  }

  // ─────────────────────────────────────────────────────
  // payment.refunded → cancel
  // ─────────────────────────────────────────────────────
  if (eventType === 'payment.refunded') {
    registration.payment_status = 'refunded';
    registration.status = 'cancelled';
    if (registration.payment) registration.payment.status = 'refunded';
    await registration.save();

    await SpecialCoursePayment.findOneAndUpdate(
      { razorpay_payment_id: payment.id },
      { status: 'refunded' }
    );

    console.log(`↩️ Workshop webhook: ${registrationId} REFUNDED`);
    return;
  }
};
