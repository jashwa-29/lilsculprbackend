const Cart = require('../../models/Cart.model');
const Product = require('../../models/Product.model');
const Order = require('../../models/Order.model');
const emailService = require('../../services/email.service');

const toPaise = (rupees) => Math.round(Number(rupees || 0) * 100);

const isPaymentAmountValid = (order, payment) => {
  const expected = toPaise(order.totalAmount);
  const actual = Number(payment.amount);
  const currency = String(payment.currency || 'INR').toUpperCase();

  if (currency !== 'INR') {
    return { ok: false, reason: `currency mismatch: expected INR, got ${currency}` };
  }
  if (!Number.isFinite(actual) || actual !== expected) {
    return { ok: false, reason: `amount mismatch: expected ${expected} paise, got ${payment.amount}` };
  }
  return { ok: true };
};

const decrementStockForOrder = async (order) => {
  for (const item of order.items || []) {
    if (!item.product) continue;
    const qty = Math.max(0, Number(item.quantity) || 0);
    if (!qty) continue;

    // Only decrement tracked stock. This is idempotent when paired with stockAdjustedAt guard.
    const updated = await Product.findOneAndUpdate(
      { _id: item.product, stock: { $type: 'number', $gte: qty } },
      { $inc: { stock: -qty } },
      { new: true }
    );

    if (!updated) {
      const product = await Product.findById(item.product).select('stock name');
      if (product && typeof product.stock === 'number') {
        await Product.findOneAndUpdate(
          { _id: item.product, stock: { $type: 'number' } },
          { $set: { stock: 0 } }
        );
        console.warn(`⚠️ Product webhook: stock clamped to 0 for ${product.name || item.product} (needed ${qty})`);
      }
    }
  }
};

const restockForOrder = async (order) => {
  for (const item of order.items || []) {
    if (!item.product) continue;
    const qty = Math.max(0, Number(item.quantity) || 0);
    if (!qty) continue;
    await Product.findOneAndUpdate(
      { _id: item.product, stock: { $type: 'number' } },
      { $inc: { stock: qty } }
    );
  }
};

const sendConfirmationEmail = async (order) => {
  const to = order.customerInfo?.email || order.customer?.email;
  if (!to) return false;

  const orderSummary = (order.items || [])
    .map(i => `- ${i.productName} x ${i.quantity} = ₹${Number(i.total || 0).toLocaleString('en-IN')}`)
    .join('\n');

  const html = `
    <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px">
      <h2 style="color:#034395">Order Confirmed 🎉</h2>
      <p>Hi ${order.customerInfo?.firstName || ''}, thank you for your order!</p>
      <p><strong>Order ID:</strong> ${order.orderId}</p>
      <p><strong>Amount Paid:</strong> ₹${Number(order.totalAmount || 0).toLocaleString('en-IN')}</p>
      <p><strong>Shipping to:</strong><br>
        ${order.shippingAddress?.fullName || ''}<br>
        ${order.shippingAddress?.addressLine1 || ''}${order.shippingAddress?.addressLine2 ? ', ' + order.shippingAddress.addressLine2 : ''}<br>
        ${order.shippingAddress?.city || ''}, ${order.shippingAddress?.state || ''} - ${order.shippingAddress?.pincode || ''}
      </p>
      <h3>Items</h3>
      <pre style="background:#f9f9f9;padding:12px;border-radius:8px">${orderSummary}</pre>
      <p style="color:#666;font-size:13px">We'll update you when your order is shipped.</p>
      <p style="color:#666;font-size:13px">— Lil Sculpr Academy</p>
    </div>
  `;

  await emailService.transporter.sendMail({
    from: emailService.from,
    to,
    subject: `Lil Sculpr - Order Confirmed: ${order.orderId}`,
    html,
  });
  return true;
};

/**
 * Product webhook handler.
 * Routed by flowType:'product' or receipt prefix 'product_'
 */
exports.handle = async (eventType, payment, refund = null) => {
  const notes = payment.notes || {};
  let orderId = notes.orderId;

  // Primary lookup: notes.orderId (set by checkout). Fallback: match the
  // Razorpay order id we stored when the payment order was created. The
  // payment entity does not always carry our order-level notes.
  let order = null;
  if (orderId) {
    order = await Order.findOne({ orderId }).populate('customer');
  }
  if (!order && payment.order_id) {
    order = await Order.findOne({ razorpayOrderId: payment.order_id }).populate('customer');
    if (order) orderId = order.orderId;
  }

  if (!order) {
    const err = new Error('Product webhook could not resolve order');
    err.details = { orderId: notes.orderId, razorpayOrderId: payment.order_id, eventType };
    console.warn('⚠️ Product webhook: could not resolve order', err.details);
    // Throw so webhook route returns 500 and Razorpay retries transient mapping issues.
    throw err;
  }

  // Integrity check: never mark an order paid based on mismatched amount/currency.
  // Refund events may be partial, so their amount should not be compared to the full order.
  const isRefundEvent = typeof eventType === 'string' && eventType.startsWith('refund.');
  if (!isRefundEvent) {
    const amountCheck = isPaymentAmountValid(order, payment);
    if (!amountCheck.ok) {
      console.error(`❌ Product webhook: ${order.orderId} ${amountCheck.reason}`, {
        paymentId: payment.id,
        razorpayOrderId: payment.order_id,
      });
      // Return without throwing: this is not a transient error; retrying won't help.
      return;
    }
  }

  // ─────────────────────────────────────────────────────
  // payment.captured → mark paid, decrement stock, clear cart, email
  // ─────────────────────────────────────────────────────
  if (eventType === 'payment.captured') {
    // Atomically transition to paid so duplicate webhook deliveries cannot
    // finalize twice. If the order was already paid, we still run idempotent
    // side effects below in case a previous attempt crashed mid-way.
    const paidOrder = await Order.findOneAndUpdate(
      { orderId, paymentStatus: { $nin: ['paid', 'refunded'] } },
      {
        $set: {
          paymentStatus: 'paid',
          orderStatus: 'confirmed',
          paidAt: new Date(),
          razorpayPaymentId: payment.id,
          razorpayOrderId: payment.order_id || order.razorpayOrderId,
        },
      },
      { new: true }
    );

    const finalOrder = paidOrder || await Order.findOne({ orderId }).populate('customer');
    if (!finalOrder) return;

    if (finalOrder.paymentStatus === 'refunded') {
      console.log(`ℹ️ Product webhook: ${orderId} refunded — ignoring captured event`);
      return;
    }
    if (finalOrder.paymentStatus !== 'paid') {
      console.log(`ℹ️ Product webhook: ${orderId} not in payable state (${finalOrder.paymentStatus}) — skip`);
      return;
    }

    // Decrement stock once. Guard prevents double-decrement on retries/races.
    if (!finalOrder.stockAdjustedAt) {
      const stockClaim = await Order.findOneAndUpdate(
        { orderId, stockAdjustedAt: null },
        { $set: { stockAdjustedAt: new Date() } },
        { new: true }
      );
      if (stockClaim) {
        try {
          await decrementStockForOrder(finalOrder);
        } catch (e) {
          await Order.updateOne({ orderId }, { $set: { stockAdjustedAt: null } });
          throw e;
        }
      }
    }

    // Clear cart once (best-effort, but don't block confirmation state).
    if (!finalOrder.cartClearedAt) {
      const customerId = finalOrder.customer?._id || finalOrder.customer;
      if (customerId) {
        const cartClaim = await Order.findOneAndUpdate(
          { orderId, cartClearedAt: null },
          { $set: { cartClearedAt: new Date() } },
          { new: true }
        );
        if (cartClaim) {
          try {
            await Cart.findOneAndUpdate({ customer: customerId }, { $set: { items: [] } });
          } catch (e) {
            await Order.updateOne({ orderId }, { $set: { cartClearedAt: null } });
            console.warn('⚠️ Product webhook: failed to clear cart:', e.message);
          }
        }
      } else {
        await Order.updateOne({ orderId, cartClearedAt: null }, { $set: { cartClearedAt: new Date() } });
      }
    }

    // Confirmation email once (best-effort).
    if (!finalOrder.confirmationEmailSentAt) {
      const emailClaim = await Order.findOneAndUpdate(
        { orderId, confirmationEmailSentAt: null },
        { $set: { confirmationEmailSentAt: new Date() } },
        { new: true }
      );
      if (emailClaim) {
        try {
          await sendConfirmationEmail(finalOrder);
        } catch (e) {
          await Order.updateOne({ orderId }, { $set: { confirmationEmailSentAt: null } });
          console.warn('⚠️ Product webhook: confirmation email failed:', e.message);
        }
      }
    }

    console.log(`✅ Product webhook: ${orderId} → PAID (₹${(Number(payment.amount) / 100).toFixed(2)})`);
    return;
  }

  // ─────────────────────────────────────────────────────
  // payment.failed
  // ─────────────────────────────────────────────────────
  if (eventType === 'payment.failed') {
    // Do not cancel the order — a failed attempt can be retried with a new
    // Razorpay payment. Only the payment status changes, and never override paid/refunded.
    const failed = await Order.findOneAndUpdate(
      { orderId, paymentStatus: { $nin: ['paid', 'refunded'] } },
      { $set: { paymentStatus: 'failed' } },
      { new: true }
    );

    if (failed) {
      console.log(`❌ Product webhook: ${orderId} FAILED`);
    } else {
      console.log(`ℹ️ Product webhook: ${orderId} not marked failed (already paid/refunded or missing)`);
    }
    return;
  }

  // ─────────────────────────────────────────────────────
  // Razorpay refund events: refund.created / refund.processed / refund.failed
  // ─────────────────────────────────────────────────────
  if (eventType === 'refund.failed' || eventType === 'refund.created') {
    console.log(`ℹ️ Product webhook: ${orderId} ${eventType} (refund=${refund?.id || '-'}) — no status change`);
    return;
  }

  if (eventType === 'refund.processed' || eventType === 'payment.refunded') {
    const refunded = await Order.findOneAndUpdate(
      { orderId, paymentStatus: { $ne: 'refunded' } },
      { $set: { paymentStatus: 'refunded' } },
      { new: true }
    );

    const finalOrder = refunded || await Order.findOne({ orderId });
    if (!finalOrder) return;

    if (finalOrder.paymentStatus !== 'refunded') {
      console.log(`ℹ️ Product webhook: ${orderId} not refunded (status: ${finalOrder.paymentStatus})`);
      return;
    }

    // Restock once only if we had previously adjusted stock for a paid order.
    if (finalOrder.stockAdjustedAt && !finalOrder.refundStockAdjustedAt) {
      const restockClaim = await Order.findOneAndUpdate(
        { orderId, refundStockAdjustedAt: null },
        { $set: { refundStockAdjustedAt: new Date() } },
        { new: true }
      );
      if (restockClaim) {
        try {
          await restockForOrder(finalOrder);
        } catch (e) {
          await Order.updateOne({ orderId }, { $set: { refundStockAdjustedAt: null } });
          throw e;
        }
      }
    }

    console.log(`↩️ Product webhook: ${orderId} REFUNDED (refund=${refund?.id || '-'})`);
    return;
  }
};
