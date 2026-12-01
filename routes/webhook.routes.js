const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const workshopWebhook = require('../controllers/webhooks/workshop.webhook');
const enrollmentWebhook = require('../controllers/webhooks/enrollment.webhook');
const feeWebhook = require('../controllers/webhooks/fee.webhook');
const productWebhook = require('../controllers/webhooks/product.webhook');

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
        console.error('❌ Invalid webhook signature');
        return res.status(400).send('Invalid signature');
      }

      const event = JSON.parse(rawBody.toString('utf8'));
      const payment = event.payload?.payment?.entity;
      const eventType = event.event;

      if (!payment || !eventType) {
        console.warn('⚠️ Malformed webhook payload');
        return res.status(400).send('Malformed payload');
      }

      console.log(`📩 Webhook: ${eventType} | payment=${payment.id} | order=${payment.order_id} | receipt=${payment.receipt}`);

      const receipt = String(payment.receipt || '');
      const notes = payment.notes || {};
      const flowType = notes.flowType;

      // Route to the correct handler
      if (flowType === 'product' || receipt.startsWith('product_')) {
        await productWebhook.handle(eventType, payment);
      } else if (flowType === 'workshop' || receipt.startsWith('workshop_') || notes.registrationId) {
        await workshopWebhook.handle(eventType, payment);
      } else if (flowType === 'enrollment' || receipt.startsWith('enroll_')) {
        await enrollmentWebhook.handle(eventType, payment);
      } else if (flowType === 'fee' || receipt.startsWith('fee_')) {
        await feeWebhook.handle(eventType, payment);
      } else {
        console.warn(`⚠️ Unroutable webhook. flowType=${flowType} receipt=${receipt}`, notes);
      }

      // Always return 200 so Razorpay stops retrying
      return res.status(200).send('Webhook processed');
    } catch (err) {
      console.error('❌ Webhook processing error:', err);
      // Return 500 so Razorpay retries transient DB/network errors with backoff
      return res.status(500).send('Webhook processing error');
    }
  }
);

module.exports = router;
