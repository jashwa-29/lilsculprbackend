const Cart = require('../../models/Cart.model');
const Product = require('../../models/Product.model');
const Order = require('../../models/Order.model');
const emailService = require('../../services/email.service');

/**
 * Product webhook handler.
 * Routed by flowType:'product' or receipt prefix 'product_'
 */
exports.handle = async (eventType, payment) => {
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
    console.warn('⚠️ Product webhook: could not resolve order', {
      orderId: notes.orderId,
      razorpayOrderId: payment.order_id,
    });
    return;
  }

  // ─────────────────────────────────────────────────────
  // payment.captured → mark paid, decrement stock, clear cart, email
  // ─────────────────────────────────────────────────────
  if (eventType === 'payment.captured') {
    // Atomically transition to paid so duplicate webhook deliveries cannot
    // decrement stock twice. If the order was already paid/refunded, skip.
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

    if (!paidOrder) {
      console.log(`ℹ️ Product webhook: ${order.orderId} already paid/refunded — skip`);
      return;
    }

    // Decrement stock for tracked products.
    for (const item of paidOrder.items) {
      if (item.product) {
        const product = await Product.findById(item.product);
        if (product && product.stock !== null && product.stock !== undefined) {
          product.stock = Math.max(0, product.stock - item.quantity);
          await product.save();
        }
      }
    }

    // Clear the customer's cart if they have an account
    if (order.customer) {
      try {
        await Cart.findOneAndUpdate({ customer: order.customer._id }, { $set: { items: [] } });
      } catch (e) {
        console.warn('⚠️ Product webhook: failed to clear cart:', e.message);
      }
    }

    console.log(`✅ Product webhook: ${order.orderId} → PAID (₹${(payment.amount / 100).toFixed(2)})`);

    // Send confirmation email (best-effort)
    try {
      const to = order.customerInfo?.email || order.customer?.email;
      if (to) {
        try {
          const orderSummary = order.items
            .map(i => `- ${i.productName} x ${i.quantity} = ₹${i.total.toLocaleString('en-IN')}`)
            .join('\n');
          const html = `
            <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px">
              <h2 style="color:#034395">Order Confirmed 🎉</h2>
              <p>Hi ${order.customerInfo?.firstName || ''}, thank you for your order!</p>
              <p><strong>Order ID:</strong> ${order.orderId}</p>
              <p><strong>Amount Paid:</strong> ₹${order.totalAmount.toLocaleString('en-IN')}</p>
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
        } catch (emailErr) {
          console.warn('⚠️ Product webhook: email failed:', emailErr.message);
        }
      }
    } catch (e) {
      console.warn('⚠️ Product webhook: email failed:', e.message);
    }
    return;
  }

  // ─────────────────────────────────────────────────────
  // payment.failed
  // ─────────────────────────────────────────────────────
  if (eventType === 'payment.failed') {
    // Do not cancel the order — a failed attempt can be retried with a new
    // Razorpay payment. Only the payment status changes.
    if (order.paymentStatus !== 'paid' && order.paymentStatus !== 'refunded') {
      order.paymentStatus = 'failed';
      await order.save();
    }
    console.log(`❌ Product webhook: ${order.orderId} FAILED`);
    return;
  }

  // ─────────────────────────────────────────────────────
  // payment.refunded
  // ─────────────────────────────────────────────────────
  if (eventType === 'payment.refunded') {
    if (order.paymentStatus === 'refunded') {
      console.log(`ℹ️ Product webhook: ${order.orderId} already refunded — skip`);
      return;
    }
    order.paymentStatus = 'refunded';
    // Best-effort: restock tracked products
    for (const item of order.items) {
      if (item.product) {
        const product = await Product.findById(item.product);
        if (product && product.stock !== null && product.stock !== undefined) {
          product.stock += item.quantity;
          await product.save();
        }
      }
    }
    await order.save();
    console.log(`↩️ Product webhook: ${order.orderId} REFUNDED`);
    return;
  }
};
