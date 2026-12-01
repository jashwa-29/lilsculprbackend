/**
 * Local webhook signature tester.
 *
 * Usage:
 *   node scripts/testWebhookSignature.js
 *   BASE_URL=http://127.0.0.1:5000 node scripts/testWebhookSignature.js
 *
 * It signs a fake payment.captured event using RAZORPAY_WEBHOOK_SECRET from .env
 * and posts it to the local backend. Expected responses:
 *
 *   - 400 Invalid signature = server secret/raw body code has a problem, or PM2 was not restarted
 *   - 400 No signature provided = header not reaching route
 *   - 500 Webhook processing error + "could not resolve order" in PM2 logs = signature passed, fake order not found (GOOD)
 *   - 200 Webhook ignored = signature passed, routing did not pick product flow
 *
 * The fake event does not modify any real order.
 */
require('dotenv').config();

const crypto = require('crypto');

const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
if (!secret) {
  console.error('RAZORPAY_WEBHOOK_SECRET is missing in .env');
  process.exit(1);
}

const baseUrl = process.env.BASE_URL || 'http://127.0.0.1:5000';

const payload = JSON.stringify({
  entity: 'event',
  account_id: 'acc_debug',
  event: 'payment.captured',
  contains: ['payment'],
  payload: {
    payment: {
      entity: {
        id: 'pay_debug_signature_test',
        entity: 'payment',
        amount: 100,
        currency: 'INR',
        status: 'captured',
        order_id: 'order_debug_signature_test',
        receipt: 'product_DEBUG_SIGNATURE_TEST',
        notes: { flowType: 'product', orderId: 'DEBUG_SIGNATURE_TEST' },
        created_at: Math.floor(Date.now() / 1000),
      },
    },
  },
  created_at: Math.floor(Date.now() / 1000),
});

const signature = crypto
  .createHmac('sha256', secret)
  .update(payload)
  .digest('hex');

fetch(`${baseUrl}/api/webhooks/razorpay`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Razorpay-Signature': signature,
    'X-Razorpay-Event-Id': `evt_debug_signature_test_${Date.now()}`,
  },
  body: payload,
})
  .then(async (res) => {
    const text = await res.text();
    console.log(`HTTP ${res.status}`);
    console.log(text);
  })
  .catch((err) => {
    console.error('Request failed:', err.message);
    process.exitCode = 1;
  });
