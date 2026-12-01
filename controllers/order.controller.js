const crypto = require('crypto');
const Razorpay = require('razorpay');
const Cart = require('../models/Cart.model');
const Order = require('../models/Order.model');
const Product = require('../models/Product.model');
const emailService = require('../services/email.service');
const delivery = require('../services/delivery.service');

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

const genOrderId = () => {
  const d = new Date();
  const y = String(d.getFullYear()).slice(-2);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `LS${y}${m}${day}${rand}`;
};

const generateUniqueOrderId = async () => {
  for (let i = 0; i < 6; i++) {
    const id = genOrderId();
    const exists = await Order.exists({ orderId: id });
    if (!exists) return id;
  }
  return `LS${Date.now()}`;
};

const buildTotals = (items) => {
  const subtotal = items.reduce((sum, i) => sum + i.total, 0);
  return { subtotal };
};

/**
 * POST /api/shop/orders
 * Creates an order from the customer's cart. Totals are recomputed server-side.
 */
exports.createOrder = async (req, res) => {
  try {
    const { shippingAddress, notes } = req.body;

    if (!shippingAddress || !shippingAddress.addressLine1 || !shippingAddress.city ||
        !shippingAddress.state || !shippingAddress.pincode) {
      return res.status(400).json({ success: false, error: 'Please provide a complete shipping address.' });
    }

    const cart = await Cart.findOne({ customer: req.customer._id }).populate('items.product');
    if (!cart || !cart.items.length) {
      return res.status(400).json({ success: false, error: 'Your cart is empty.' });
    }

    const settings = await delivery.getSettings();
    const zones = await delivery.getActiveZones();

    const items = [];
    for (const item of cart.items) {
      const product = item.product;
      if (!product || !product.isActive) {
        return res.status(400).json({ success: false, error: 'One of the products in your cart is no longer available.' });
      }
      if (product.inStock === false) {
        return res.status(400).json({ success: false, error: `"${product.name}" is out of stock.` });
      }
      if (product.stock !== null && product.stock !== undefined && product.stock < item.quantity) {
        return res.status(400).json({ success: false, error: `Only ${product.stock} of "${product.name}" left in stock.` });
      }

      items.push({
        product: product._id,
        productName: product.name,
        productImage: product.imageUrl,
        price: product.price, // always trust DB price, never the client
        quantity: item.quantity,
        total: product.price * item.quantity,
        weightGrams: delivery.getItemWeightGrams(product, settings),
      });
    }

    const { subtotal } = buildTotals(items);
    const quote = delivery.calculateDeliveryQuote({
      address: shippingAddress,
      items: items.map((item) => ({ weightGrams: item.weightGrams, quantity: item.quantity })),
      subtotal,
      zones,
      settings,
    });

    if (!quote.serviceable) {
      return res.status(400).json({
        success: false,
        error: quote.note || 'Delivery is not available to this address yet.',
      });
    }

    const shippingFee = quote.shippingFee;
    const totalAmount = subtotal + shippingFee;
    const orderId = await generateUniqueOrderId();

    const order = await Order.create({
      orderId,
      customer: req.customer._id,
      customerInfo: {
        firstName: req.customer.firstName,
        lastName: req.customer.lastName,
        email: req.customer.email,
        phone: req.customer.phone,
      },
      shippingAddress: {
        fullName: shippingAddress.fullName || `${req.customer.firstName} ${req.customer.lastName}`.trim(),
        phone: shippingAddress.phone || req.customer.phone,
        addressLine1: shippingAddress.addressLine1,
        addressLine2: shippingAddress.addressLine2 || '',
        city: shippingAddress.city,
        state: shippingAddress.state,
        pincode: shippingAddress.pincode,
      },
      items,
      subtotal,
      shippingFee,
      totalWeightGrams: quote.totalWeightGrams,
      shippingDetails: {
        zoneId: quote.zone?.id || '',
        zoneName: quote.zone?.name || '',
        slabLabel: quote.slab?.label || '',
        rateSource: quote.rateSource,
        freeShippingApplied: quote.freeShippingApplied,
        freeShippingThreshold: quote.freeShippingThreshold,
        note: quote.note || '',
      },
      totalAmount,
      paymentMethod: 'razorpay',
      paymentStatus: 'pending',
      orderStatus: 'pending',
      notes: notes || '',
    });

    res.status(201).json({ success: true, message: 'Order created.', order, quote });
  } catch (error) {
    console.error('Create Shop Order Error:', error);
    res.status(500).json({ success: false, error: 'Failed to create order.' });
  }
};

/**
 * POST /api/shop/orders/:orderId/pay
 * Creates (or recreates) a Razorpay order for an existing pending order.
 */
exports.createPaymentOrder = async (req, res) => {
  try {
    const { orderId } = req.params;
    const order = await Order.findOne({ orderId, customer: req.customer._id });

    if (!order) {
      return res.status(404).json({ success: false, error: 'Order not found.' });
    }
    if (order.paymentStatus === 'paid') {
      return res.status(400).json({ success: false, error: 'This order has already been paid.' });
    }

    const amountPaise = Math.round(Number(order.totalAmount || 0) * 100);
    if (!Number.isFinite(amountPaise) || amountPaise < 100) {
      return res.status(400).json({
        success: false,
        error: 'Order amount must be at least ₹1 before payment.',
      });
    }

    const rzpOrder = await razorpay.orders.create({
      amount: amountPaise,
      currency: 'INR',
      receipt: `product_${order.orderId}`.slice(0, 40),
      notes: {
        flowType: 'product',
        orderId: order.orderId,
        customerId: String(req.customer._id),
      },
    });

    order.razorpayOrderId = rzpOrder.id;
    order.paymentStatus = 'pending';
    await order.save();

    res.json({
      success: true,
      key_id: process.env.RAZORPAY_KEY_ID,
      order: {
        id: rzpOrder.id,
        amount: rzpOrder.amount,
        currency: rzpOrder.currency,
      },
      internalOrderId: order.orderId,
    });
  } catch (error) {
    console.error('Create Shop Payment Order Error:', error);
    res.status(500).json({ success: false, error: 'Failed to start payment. Please try again.' });
  }
};

/**
 * POST /api/shop/orders/:orderId/verify
 * Signature check only. The Razorpay webhook (payment.captured) performs the
 * DB writes (paid status, stock decrement, cart clear, email).
 */
exports.verifyPayment = async (req, res) => {
  try {
    const { orderId } = req.params;
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ success: false, error: 'Missing payment details.' });
    }

    const order = await Order.findOne({ orderId, customer: req.customer._id });
    if (!order) {
      return res.status(404).json({ success: false, error: 'Order not found.' });
    }

    const expected = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    if (expected !== razorpay_signature) {
      return res.status(400).json({ success: false, error: 'Invalid payment signature.' });
    }

    // Guard against the webhook arriving before this call: never downgrade an
    // order that the webhook already marked paid.
    const updated = await Order.findOneAndUpdate(
      { orderId, customer: req.customer._id, paymentStatus: { $nin: ['paid', 'refunded'] } },
      {
        $set: {
          paymentStatus: 'payment_confirming',
          razorpayPaymentId: razorpay_payment_id,
          razorpaySignature: razorpay_signature,
        },
      },
      { new: true }
    );

    const finalOrder = updated || await Order.findOne({ orderId, customer: req.customer._id });
    if (!finalOrder) {
      return res.status(404).json({ success: false, error: 'Order not found.' });
    }

    const alreadyPaid = finalOrder.paymentStatus === 'paid';

    res.json({
      success: true,
      message: alreadyPaid ? 'Payment confirmed.' : 'Payment received. Confirming with bank...',
      status: alreadyPaid ? 'paid' : 'confirming',
      orderId: finalOrder.orderId,
    });
  } catch (error) {
    console.error('Verify Shop Payment Error:', error);
    res.status(500).json({ success: false, error: 'Failed to verify payment.' });
  }
};

/**
 * GET /api/shop/orders/:orderId/status
 * Lightweight public-ish (auth-protected) polling endpoint.
 */
exports.getOrderStatus = async (req, res) => {
  try {
    const order = await Order.findOne({ orderId: req.params.orderId, customer: req.customer._id })
      .select('orderId paymentStatus orderStatus totalAmount paidAt createdAt');

    if (!order) {
      return res.status(404).json({ success: false, error: 'Order not found.' });
    }

    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');

    res.json({
      success: true,
      order: {
        orderId: order.orderId,
        paymentStatus: order.paymentStatus,
        orderStatus: order.orderStatus,
        totalAmount: order.totalAmount,
        paidAt: order.paidAt,
        createdAt: order.createdAt,
      },
    });
  } catch (error) {
    console.error('Get Shop Order Status Error:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch order status.' });
  }
};

/**
 * GET /api/shop/orders/:orderId
 */
exports.getOrder = async (req, res) => {
  try {
    const order = await Order.findOne({ orderId: req.params.orderId, customer: req.customer._id });
    if (!order) {
      return res.status(404).json({ success: false, error: 'Order not found.' });
    }
    res.json({ success: true, order });
  } catch (error) {
    console.error('Get Shop Order Error:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch order.' });
  }
};

/**
 * GET /api/shop/orders
 */
exports.listOrders = async (req, res) => {
  try {
    const orders = await Order.find({ customer: req.customer._id })
      .sort({ createdAt: -1 })
      .select('orderId items subtotal shippingFee totalAmount paymentStatus orderStatus paymentMethod paidAt createdAt');

    res.json({ success: true, orders });
  } catch (error) {
    console.error('List Shop Orders Error:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch orders.' });
  }
};

/**
 * PUT /api/shop/orders/:orderId/cancel
 * Customers may cancel only while the order is still pending/unpaid.
 */
exports.cancelOrder = async (req, res) => {
  try {
    const order = await Order.findOne({ orderId: req.params.orderId, customer: req.customer._id });
    if (!order) {
      return res.status(404).json({ success: false, error: 'Order not found.' });
    }

    if (order.paymentStatus === 'paid') {
      return res.status(400).json({ success: false, error: 'Paid orders cannot be cancelled online. Please contact support.' });
    }
    if (!['pending', 'failed'].includes(order.paymentStatus)) {
      return res.status(400).json({ success: false, error: 'This order can no longer be cancelled.' });
    }

    order.orderStatus = 'cancelled';
    order.paymentStatus = 'failed';
    await order.save();

    res.json({ success: true, message: 'Order cancelled.', order });
  } catch (error) {
    console.error('Cancel Shop Order Error:', error);
    res.status(500).json({ success: false, error: 'Failed to cancel order.' });
  }
};

const VALID_ORDER_STATUSES = ['pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled'];

const ORDER_STATUS_EMAIL_COPY = {
  pending: {
    subject: 'Order Status Update',
    heading: 'Order Pending',
    message: 'Your order is currently pending.',
    color: '#6b7280',
  },
  confirmed: {
    subject: 'Order Confirmed',
    heading: 'Order Confirmed 🎉',
    message: 'Your order has been confirmed and is getting ready for packing.',
    color: '#2563eb',
  },
  processing: {
    subject: 'Order Being Packed',
    heading: 'Your Order is Being Prepared 📦',
    message: 'We are carefully packing your items for dispatch.',
    color: '#7c3aed',
  },
  shipped: {
    subject: 'Order Shipped',
    heading: 'Your Order Has Been Shipped 🚚',
    message: 'Great news! Your order is on its way to you.',
    color: '#ea580c',
  },
  delivered: {
    subject: 'Order Delivered',
    heading: 'Order Delivered ✅',
    message: 'Your order has been delivered. We hope you love your Lil Sculpr products!',
    color: '#16a34a',
  },
  cancelled: {
    subject: 'Order Cancelled',
    heading: 'Order Cancelled',
    message: 'Your order has been cancelled. If you have any questions, please reply to this email.',
    color: '#dc2626',
  },
};

const escapeHtml = (str) =>
  String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/**
 * GET /api/shop/admin/orders
 * Admin: list all shop orders with search, status, payment, and date filters.
 */
exports.adminListOrders = async (req, res) => {
  try {
    const { orderStatus, paymentStatus, search, from, to } = req.query;
    const filter = {};

    if (orderStatus && orderStatus !== 'all') {
      filter.orderStatus = orderStatus;
    }
    if (paymentStatus && paymentStatus !== 'all') {
      filter.paymentStatus = paymentStatus;
    }
    if (from || to) {
      filter.createdAt = {};
      if (from) filter.createdAt.$gte = new Date(from);
      if (to) {
        const end = new Date(to);
        end.setHours(23, 59, 59, 999);
        filter.createdAt.$lte = end;
      }
    }
    if (search && search.trim()) {
      const rx = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [
        { orderId: rx },
        { 'customerInfo.firstName': rx },
        { 'customerInfo.lastName': rx },
        { 'customerInfo.email': rx },
        { 'customerInfo.phone': rx },
        { 'shippingAddress.city': rx },
        { 'shippingAddress.pincode': rx },
        { razorpayPaymentId: rx },
        { trackingNumber: rx },
      ];
    }

    const orders = await Order.find(filter)
      .sort({ createdAt: -1 })
      .populate('customer', 'firstName lastName email phone');

    const allOrders = await Order.find().select('orderStatus paymentStatus totalAmount');
    const stats = {
      total: allOrders.length,
      pending: 0,
      confirmed: 0,
      processing: 0,
      shipped: 0,
      delivered: 0,
      cancelled: 0,
      paidRevenue: 0,
    };

    for (const o of allOrders) {
      if (stats[o.orderStatus] !== undefined) stats[o.orderStatus] += 1;
      if (o.paymentStatus === 'paid') stats.paidRevenue += Number(o.totalAmount || 0);
    }

    res.json({ success: true, orders, stats });
  } catch (error) {
    console.error('Admin List Shop Orders Error:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch orders.' });
  }
};

/**
 * GET /api/shop/admin/orders/:orderId
 * Admin: get full details of a single order.
 */
exports.adminGetOrder = async (req, res) => {
  try {
    const order = await Order.findOne({ orderId: req.params.orderId })
      .populate('customer', 'firstName lastName email phone');

    if (!order) {
      return res.status(404).json({ success: false, error: 'Order not found.' });
    }

    res.json({ success: true, order });
  } catch (error) {
    console.error('Admin Get Shop Order Error:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch order.' });
  }
};

/**
 * PUT /api/shop/admin/orders/:orderId/status
 * Admin: update order status, optional tracking info/note, and optionally email the customer.
 */
exports.adminUpdateOrderStatus = async (req, res) => {
  try {
    const { orderId } = req.params;
    const {
      orderStatus,
      note = '',
      trackingNumber,
      trackingUrl,
      courierName,
      notifyCustomer = true,
    } = req.body;

    if (!VALID_ORDER_STATUSES.includes(orderStatus)) {
      return res.status(400).json({
        success: false,
        error: `Invalid orderStatus. Must be one of: ${VALID_ORDER_STATUSES.join(', ')}`,
      });
    }

    const order = await Order.findOne({ orderId }).populate('customer', 'firstName lastName email phone');
    if (!order) {
      return res.status(404).json({ success: false, error: 'Order not found.' });
    }

    order.orderStatus = orderStatus;
    if (trackingNumber !== undefined) order.trackingNumber = String(trackingNumber).trim();
    if (trackingUrl !== undefined) order.trackingUrl = String(trackingUrl).trim();
    if (courierName !== undefined) order.courierName = String(courierName).trim();
    if (note && String(note).trim()) order.notes = String(note).trim();
    if (orderStatus === 'delivered' && !order.deliveredAt) {
      order.deliveredAt = new Date();
    }

    let emailSent = false;
    let emailError = null;
    const recipientEmail = order.customerInfo?.email || order.customer?.email;

    if (notifyCustomer && recipientEmail) {
      try {
        const copy = ORDER_STATUS_EMAIL_COPY[orderStatus] || ORDER_STATUS_EMAIL_COPY.pending;
        const itemsHtml = (order.items || [])
          .map(
            (i) =>
              `<tr>
                <td style="padding:8px 0;border-bottom:1px solid #eee">${escapeHtml(i.productName)} &times; ${i.quantity}</td>
                <td style="padding:8px 0;border-bottom:1px solid #eee;text-align:right">₹${Number(i.total || 0).toLocaleString('en-IN')}</td>
              </tr>`
          )
          .join('');

        const trackingHtml =
          order.courierName || order.trackingNumber || order.trackingUrl
            ? `<div style="background:#f8f7ff;border:1px solid #e8e4f0;border-radius:8px;padding:12px 16px;margin:16px 0">
                <p style="margin:0 0 6px;font-weight:bold;color:#1e1b2e">Tracking Information</p>
                ${order.courierName ? `<p style="margin:2px 0;font-size:14px"><strong>Courier:</strong> ${escapeHtml(order.courierName)}</p>` : ''}
                ${order.trackingNumber ? `<p style="margin:2px 0;font-size:14px"><strong>Tracking ID:</strong> ${escapeHtml(order.trackingNumber)}</p>` : ''}
                ${order.trackingUrl ? `<p style="margin:6px 0 0;font-size:14px"><a href="${escapeHtml(order.trackingUrl)}" style="color:#f97316;font-weight:bold">Track Your Package &rarr;</a></p>` : ''}
              </div>`
            : '';

        const noteHtml =
          note && String(note).trim()
            ? `<div style="background:#fff7ed;border-left:4px solid #f97316;padding:10px 14px;margin:16px 0;font-size:14px">
                <strong>Note from Lil Sculpr:</strong> ${escapeHtml(String(note).trim())}
              </div>`
            : '';

        const html = `
          <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:24px;border:1px solid #e8e4f0;border-radius:12px">
            <div style="margin-bottom:16px">
              <span style="display:inline-block;padding:4px 12px;border-radius:999px;font-size:12px;font-weight:bold;color:#fff;background:${copy.color};text-transform:uppercase">
                ${escapeHtml(orderStatus)}
              </span>
            </div>
            <h2 style="color:#1e1b2e;margin:0 0 8px">${copy.heading}</h2>
            <p style="color:#4b5563;font-size:15px;line-height:1.5">Hi ${escapeHtml(order.customerInfo?.firstName || 'Customer')},</p>
            <p style="color:#4b5563;font-size:15px;line-height:1.5">${copy.message}</p>
            ${noteHtml}
            ${trackingHtml}
            <p style="margin:16px 0 6px;font-size:14px"><strong>Order ID:</strong> ${escapeHtml(order.orderId)}</p>
            <p style="margin:0 0 12px;font-size:14px"><strong>Total Amount:</strong> ₹${Number(order.totalAmount || 0).toLocaleString('en-IN')}</p>
            <table style="width:100%;border-collapse:collapse;font-size:14px;margin-bottom:16px">
              ${itemsHtml}
            </table>
            <p style="color:#6b7280;font-size:13px;margin:0">
              <strong>Shipping to:</strong>
              ${escapeHtml(order.shippingAddress?.fullName || `${order.customerInfo?.firstName || ''} ${order.customerInfo?.lastName || ''}`)},
              ${escapeHtml(order.shippingAddress?.addressLine1 || '')},
              ${escapeHtml(order.shippingAddress?.city || '')}, ${escapeHtml(order.shippingAddress?.state || '')} - ${escapeHtml(order.shippingAddress?.pincode || '')}
            </p>
            <p style="color:#9ca3af;font-size:12px;margin-top:20px">— Lil Sculpr Academy</p>
          </div>
        `;

        await emailService.transporter.sendMail({
          from: emailService.from,
          to: recipientEmail,
          subject: `Lil Sculpr - ${copy.subject} (${order.orderId})`,
          html,
        });
        emailSent = true;
        order.lastNotifiedAt = new Date();
      } catch (err) {
        console.warn('⚠️ Admin order status email failed:', err.message);
        emailError = err.message;
      }
    }

    order.statusHistory = order.statusHistory || [];
    order.statusHistory.push({
      status: orderStatus,
      note: String(note || '').trim(),
      notifiedCustomer: emailSent,
      updatedBy: req.admin?.email || 'Admin',
      updatedAt: new Date(),
    });

    await order.save();

    res.json({
      success: true,
      message: emailSent
        ? `Order updated to ${orderStatus} and notification email sent.`
        : `Order updated to ${orderStatus}.`,
      order,
      emailSent,
      emailError,
    });
  } catch (error) {
    console.error('Admin Update Shop Order Status Error:', error);
    res.status(500).json({ success: false, error: 'Failed to update order status.' });
  }
};
