const mongoose = require('mongoose');

const categorySchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true
  },
  // Which list the category belongs to. No default on purpose: categories made
  // before this field existed have no type and show in both lists until
  // scripts/separateCategories.js labels them.
  type: {
    type: String,
    enum: ['gallery', 'shop']
  },
  icon: {
    type: String,
    default: '📁'
  },
  isActive: {
    type: Boolean,
    default: true
  },
  displayOrder: {
    type: Number,
    default: 0
  }
}, {
  timestamps: true
});

// Index for faster queries
categorySchema.index({ type: 1, isActive: 1, displayOrder: 1 });
// The same name may exist once in each list
categorySchema.index({ name: 1, type: 1 }, { unique: true });

// Filter for one list. null also matches categories that have no type yet.
categorySchema.statics.typeFilter = (type) => ({ type: { $in: [type, null] } });

module.exports = mongoose.model('Category', categorySchema);
