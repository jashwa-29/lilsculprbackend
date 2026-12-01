/**
 * Reconcile stuck shop orders using Razorpay's API.
 *
 * Usage:
 *   node scripts/reconcileShopOrders.js LS261201YGQC
 *   node scripts/reconcileShopOrders.js --all
 *
 * It only finalizes orders when Razorpay reports the payment as captured.
 * It reuses the idempotent product webhook finalizer, so replaying this script
 * is safe.
 */
require('dotenv').config();

const mongoose = require('mongoose');
const Razorpay = require('razorpay');
// Register the Customer model so Order.populate('customer') works in standalone scripts.
require('../models/Customer.model');
const Order = require('../models/Order.model');
const productWebhook = require('../controllers/webhooks/product.webhook');

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

const arg = process.argv[2];
const all = !arg || arg === '--all';
const orderId = arg && arg !== '--all' ? arg : null;

const fetchPaymentForOrder = async (order) => {
  if (order.razorpayPaymentId) {
    return razorpay.payments.fetch(order.razorpayPaymentId);
  }

  if (order.razorpayOrderId) {
    const result = await razorpay.orders.fetchPayments(order.razorpayOrderId);
    const payments = (result && result.items ? result.items : [])
      .slice()
      .sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));

    const captured = payments.find((p) => p.status === 'captured');
    if (captured) return razorpay.payments.fetch(captured.id);
    if (payments[0]) return razorpay.payments.fetch(payments[0].id);
  }

  return null;
};

const reconcile = async () => {
  const uri = process.env.ATLAS_URI || process.env.MONGO_URI;
  if (!uri) throw new Error('ATLAS_URI or MONGO_URI is not configured');

  await mongoose.connect(uri);

  const filter = orderId
    ? { orderId }
    : { paymentStatus: { $in: ['pending', 'payment_confirming'] } };

  const orders = await Order.find(filter)
    .sort({ createdAt: -1 })
    .limit(orderId ? 1 : 50)
    .populate('customer');

  if (!orders.length) {
    console.log('No matching orders found.');
    return;
  }

  let fixed = 0;
  let skipped = 0;

  for (const order of orders) {
    try {
      const payment = await fetchPaymentForOrder(order);

      if (!payment) {
        console.log(`⏭️ ${order.orderId}: no Razorpay payment found`);
        skipped += 1;
        continue;
      }

      if (payment.status !== 'captured') {
        console.log(`⏭️ ${order.orderId}: payment ${payment.id} status=${payment.status}, skipping`);
        skipped += 1;
        continue;
      }

      const expectedAmount = Math.round(Number(order.totalAmount || 0) * 100);
      if (Number(payment.amount) !== expectedAmount) {
        console.warn(
          `⚠️ ${order.orderId}: amount mismatch expected=${expectedAmount}, got=${payment.amount} — skipping`
        );
        skipped += 1;
        continue;
      }

      // Reuse the exact webhook finalizer: paid status + stock + cart + email, all idempotent.
      await productWebhook.handle('payment.captured', payment);

      const finalOrder = await Order.findOne({ orderId: order.orderId })
        .select('orderId paymentStatus orderStatus paidAt razorpayPaymentId');

      console.log(`✅ ${order.orderId}: ${JSON.stringify(finalOrder)}`);
      fixed += 1;
    } catch (err) {
      console.error(`❌ ${order.orderId}: reconciliation failed:`, err.message);
      skipped += 1;
    }
  }

  console.log(`\nDone. fixed=${fixed}, skipped=${skipped}`);
};

reconcile()
  .catch((err) => {
    console.error('Reconciliation script failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.connection.close();
  });
