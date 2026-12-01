const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const Razorpay = require('razorpay');
const Order = require('../models/Order.model');
const workshopWebhook = require('../controllers/webhooks/workshop.webhook');
const enrollmentWebhook = require('../controllers/webhooks/enrollment.webhook');
const feeWebhook = require('../controllers/webhooks/fee.webhook');
const productWebhook = require('../controllers/webhooks/product.webhook');

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

/**
 * Unified Razorpay webhook endpoint.
 *
 * NOTE: This route must be mounted in server.js BEFORE express.json()
 * so the raw body is preserved for signature verification.
 */

/**
 * Returns true when the configured secret is missing or still a placeholder.
 */
const isUnconfiguredSecret = (secret) =>
  !secret ||
  secret === 'your_webhook_secret_here' ||
  secret.startsWith('whsec_REPLACE');

/**
 * Constant-time signature comparison (guards against timing attacks).
 */
const safeCompare = (a, b) => {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

router.post(
  '/razorpay',
  express.raw({ type: 'application/json' }),
  async (req, res) => {
    try {
      const signature = req.headers['x-razorpay-signature'];
      const eventId = req.headers['x-razorpay-event-id'] || null;
      if (!signature) {
        return res.status(400).send('No signature provided');
      }

      const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
      if (isUnconfiguredSecret(secret)) {
        console.error('❌ RAZORPAY_WEBHOOK_SECRET is missing or placeholder');
        return res.status(500).send('Webhook secret not configured');
      }

      // Verify signature against RAW body
      const rawBody = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}));

      const expectedSignature = crypto
        .createHmac('sha256', secret)
        .update(rawBody)
        .digest('hex');

      if (!safeCompare(expectedSignature, signature)) {
        console.error('❌ Invalid webhook signature', {
          eventId,
          signatureLength: String(signature).length,
          bodyBytes: rawBody.length,
        });
        return res.status(400).send('Invalid signature');
      }

      const event = JSON.parse(rawBody.toString('utf8'));
      const eventType = event.event;
      const paymentEntity = event.payload?.payment?.entity;
      const refundEntity = event.payload?.refund?.entity;
      const isRefundEvent = typeof eventType === 'string' && eventType.startsWith('refund.');

      let payment = paymentEntity;
      let refund = null;

      // Razorpay refund webhooks contain payload.refund.entity, not payload.payment.entity.
      // Fetch the payment so we can still route by receipt/notes/order_id.
      if (isRefundEvent && refundEntity) {
        refund = refundEntity;
        if (!refund.payment_id) {
          console.warn('⚠️ Refund webhook missing payment_id');
          return res.status(400).send('Malformed refund payload');
        }
        payment = await razorpay.payments.fetch(refund.payment_id);
      }

      if (!payment || !eventType) {
        console.warn('⚠️ Malformed webhook payload', { eventType, hasPayment: !!payment, hasRefund: !!refund });
        return res.status(400).send('Malformed payload');
      }

      console.log(
        `📩 Webhook: ${eventType} | eventId=${eventId || '-'} | ` +
        `payment=${payment.id || refund?.payment_id} | ` +
        `refund=${refund?.id || '-'} | order=${payment.order_id} | receipt=${payment.receipt}`
      );

      const receipt = String(payment.receipt || refund?.receipt || '');
      const notes = payment.notes || refund?.notes || {};
      const flowType = notes.flowType;

      // Fallback routing: Razorpay does not always include order-level notes/receipt
      // in the payment entity. We store razorpayOrderId on shop orders, so use that
      // to identify product payments when possible.
      let matchedShopOrder = null;
      if (payment.order_id) {
        matchedShopOrder = await Order.findOne({ razorpayOrderId: payment.order_id })
          .select('orderId razorpayOrderId razorpayPaymentId paymentStatus');
      }
      if (!matchedShopOrder && payment.id) {
        matchedShopOrder = await Order.findOne({ razorpayPaymentId: payment.id })
          .select('orderId razorpayOrderId razorpayPaymentId paymentStatus');
      }

      const isProductFlow =
        flowType === 'product' ||
        receipt.startsWith('product_') ||
        !!matchedShopOrder;

      // `order.paid` is another success event. Normalize it to payment.captured
      // for idempotent finalizers.
      const normalizedEventType =
        eventType === 'order.paid' && payment ? 'payment.captured' : eventType;

      // Route to the correct handler
      let handled = false;
      if (isProductFlow) {
        await productWebhook.handle(normalizedEventType, payment, refund);
        handled = true;
      } else if (flowType === 'workshop' || receipt.startsWith('workshop_') || notes.registrationId) {
        await workshopWebhook.handle(normalizedEventType, payment, refund);
        handled = true;
      } else if (flowType === 'enrollment' || receipt.startsWith('enroll_')) {
        await enrollmentWebhook.handle(normalizedEventType, payment, refund);
        handled = true;
      } else if (flowType === 'fee' || receipt.startsWith('fee_')) {
        await feeWebhook.handle(normalizedEventType, payment, refund);
        handled = true;
      } else {
        console.warn(`⚠️ Unroutable webhook. flowType=${flowType} receipt=${receipt} event=${eventType} payment=${payment.id} order=${payment.order_id}`, notes);
        // Return 200 for truly unknown flows to avoid endless retries, but make it visible in logs.
      }

      return res.status(200).send(handled ? 'Webhook processed' : 'Webhook ignored');
    } catch (err) {
      console.error('❌ Webhook processing error:', err);
      // Return 500 so Razorpay retries transient DB/network errors with backoff
      return res.status(500).send('Webhook processing error');
    }
  }
);

module.exports = router;
