const mongoose = require('mongoose');

/**
 * One weight slab inside a delivery zone.
 *
 * Weights are stored in GRAMS so the maths is always integer-safe.
 *   minWeightInclusive (e.g. 0)
 *   maxWeightInclusive (e.g. 500) — null means "no upper limit"
 */
const weightSlabSchema = new mongoose.Schema({
  minWeight: { type: Number, required: true, min: 0 },
  maxWeight: { type: Number, default: null, min: 0 },
  charge: { type: Number, required: true, min: 0 }
}, { _id: true });

/**
 * A delivery zone groups a geography with its weight-based rate card.
 *
 *   country = India, state = ''        -> applies to the whole country
 *   country = India, state = Kerala    -> applies to every city in Kerala
 *   country = India, state = Kerala,
 *   cities = ['Kochi', 'Thrissur']     -> applies only to those cities
 *
 * More specific zones (city > state > country) automatically win. When two
 * zones are equally specific, the one with the higher `priority` wins.
 */
const deliveryZoneSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  country: { type: String, default: 'India', trim: true },
  state: { type: String, default: '', trim: true },
  cities: { type: [String], default: [] },
  slabs: { type: [weightSlabSchema], default: [] },
  // null = inherit the global free-shipping threshold. 0 = disable free
  // shipping for this zone. Any other number overrides the global threshold.
  freeShippingThreshold: { type: Number, default: null, min: 0 },
  isActive: { type: Boolean, default: true },
  priority: { type: Number, default: 0 },
  notes: { type: String, default: '' }
}, { timestamps: true });

deliveryZoneSchema.index({ country: 1, state: 1, isActive: 1 });
deliveryZoneSchema.index({ isActive: 1, priority: -1 });

module.exports = mongoose.model('DeliveryZone', deliveryZoneSchema);
module.exports.weightSlabSchema = weightSlabSchema;
