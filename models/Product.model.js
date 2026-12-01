const mongoose = require('mongoose');

const productSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true
  },
  slug: {
    type: String,
    trim: true
  },
  description: {
    type: String,
    trim: true,
    default: ''
  },
  price: {
    type: Number,
    required: true,
    min: 0
  },
  // Shipping weight for ONE unit, used by the location + weight delivery
  // engine. Stored in grams or kilograms depending on weightUnit.
  weight: {
    type: Number,
    min: 0,
    default: 0
  },
  weightUnit: {
    type: String,
    enum: ['g', 'kg'],
    default: 'g'
  },
  oldPrice: {
    type: Number,
    min: 0,
    default: null
  },
  imageUrl: {
    type: String,
    default: ''
  },
  category: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Category',
    required: true
  },
  badge: {
    type: String,
    default: ''
  },
  rating: {
    type: Number,
    min: 0,
    max: 5,
    default: 4.5
  },
  reviews: {
    type: Number,
    min: 0,
    default: 0
  },
  specs: {
    type: [String],
    default: []
  },
  isActive: {
    type: Boolean,
    default: true
  },
  inStock: {
    type: Boolean,
    default: true
  },
  // Optional stock counter. null = stock is not tracked (unlimited).
  // When set to a number it is enforced at checkout and decremented by the
  // Razorpay product webhook once payment is captured.
  stock: {
    type: Number,
    min: 0,
    default: null
  },
  featured: {
    type: Boolean,
    default: false
  },
  displayOrder: {
    type: Number,
    default: 0
  }
}, {
  timestamps: true
});

productSchema.index({ category: 1, isActive: 1 });
productSchema.index({ isActive: 1, featured: 1, displayOrder: 1 });

module.exports = mongoose.model('Product', productSchema);
