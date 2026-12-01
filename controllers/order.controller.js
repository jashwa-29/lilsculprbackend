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

    const rzpOrder = await razorpay.orders.create({
      amount: Math.round(order.totalAmount * 100),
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
