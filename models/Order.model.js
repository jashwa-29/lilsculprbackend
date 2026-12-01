const mongoose = require('mongoose');

const orderItemSchema = new mongoose.Schema({
  product: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Product',
  },
  productName: { type: String, required: true },
  productImage: { type: String },
  price: { type: Number, required: true },
  quantity: { type: Number, required: true, min: 1 },
  total: { type: Number, required: true },
  weightGrams: { type: Number, default: 0 }
}, { _id: false });

const orderSchema = new mongoose.Schema({
  orderId: {
    type: String,
    unique: true,
    required: true
  },
  customer: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Customer',
    default: null
  },
  customerInfo: {
    firstName: { type: String, required: true },
    lastName: { type: String, required: true },
    email: { type: String, required: true },
    phone: { type: String, required: true }
  },
  shippingAddress: {
    addressLine1: { type: String, required: true },
    addressLine2: { type: String },
    city: { type: String, required: true },
    state: { type: String, required: true },
    pincode: { type: String, required: true },
    fullName: { type: String },
    phone: { type: String }
  },
  items: [orderItemSchema],
  subtotal: { type: Number, required: true },
  shippingFee: { type: Number, default: 0 },
  // Snapshot of the delivery calculation so an order always shows the rule
  // that was actually applied, even if the admin later edits the zone.
  totalWeightGrams: { type: Number, default: 0 },
  shippingDetails: {
    zoneId: { type: String },
    zoneName: { type: String },
    slabLabel: { type: String },
    rateSource: { type: String },
    freeShippingApplied: { type: Boolean, default: false },
    freeShippingThreshold: { type: Number },
    note: { type: String }
  },
  totalAmount: { type: Number, required: true },
  paymentMethod: {
    type: String,
    enum: ['razorpay', 'cod'],
    default: 'razorpay'
  },
  paymentStatus: {
    type: String,
    enum: ['pending', 'payment_confirming', 'paid', 'failed', 'refunded'],
    default: 'pending'
  },
  orderStatus: {
    type: String,
    enum: ['pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled'],
    default: 'pending'
  },
  razorpayOrderId: { type: String },
  razorpayPaymentId: { type: String },
  razorpaySignature: { type: String },
  notes: { type: String },
  trackingNumber: { type: String, trim: true, default: '' },
  trackingUrl: { type: String, trim: true, default: '' },
  courierName: { type: String, trim: true, default: '' },
  lastNotifiedAt: { type: Date },
  statusHistory: [{
    status: { type: String },
    note: { type: String },
    notifiedCustomer: { type: Boolean, default: false },
    updatedBy: { type: String },
    updatedAt: { type: Date, default: Date.now },
  }],
  paidAt: { type: Date },
  deliveredAt: { type: Date },
  // Idempotency guards for webhook side effects
  stockAdjustedAt: { type: Date },
  cartClearedAt: { type: Date },
  confirmationEmailSentAt: { type: Date },
  refundStockAdjustedAt: { type: Date },
}, { timestamps: true });

orderSchema.index({ customer: 1, createdAt: -1 });
orderSchema.index({ paymentStatus: 1, orderStatus: 1 });

module.exports = mongoose.model('Order', orderSchema);
