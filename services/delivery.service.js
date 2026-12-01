const DeliveryZone = require('../models/DeliveryZone.model');
const Config = require('../models/config.model');

const SETTINGS_KEY = 'delivery_settings';

/**
 * Global delivery defaults. Every value can be changed by the admin from
 * Shop → Delivery Charges.
 *
 * freeShippingThreshold: 0 disables free shipping, otherwise the order
 *                        subtotal (₹) at/above which delivery becomes free.
 * defaultCharge:         used when no zone matches (and checkout is allowed
 *                        outside zones) or when an order is heavier than every
 *                        configured slab.
 * defaultWeightGrams:    fallback per-unit weight for products with no weight
 *                        configured. Keeps old products quoteable.
 */
const DEFAULT_SETTINGS = Object.freeze({
  freeShippingThreshold: 999,
  defaultCharge: 50,
  defaultWeightGrams: 500,
  allowUnserviceableCheckout: true
});

const INDIAN_STATES = [
  'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chhattisgarh',
  'Goa', 'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jharkhand', 'Karnataka',
  'Kerala', 'Madhya Pradesh', 'Maharashtra', 'Manipur', 'Meghalaya', 'Mizoram',
  'Nagaland', 'Odisha', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu',
  'Telangana', 'Tripura', 'Uttar Pradesh', 'Uttarakhand', 'West Bengal',
  // Union territories
  'Andaman and Nicobar Islands', 'Chandigarh', 'Dadra and Nagar Haveli and Daman and Diu',
  'Delhi', 'Jammu and Kashmir', 'Ladakh', 'Lakshadweep', 'Puducherry'
];

const COUNTRIES = ['India'];

// ─── tiny helpers ──────────────────────────────────────────────────────
const toNonNegative = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

const normalize = (value) => String(value == null ? '' : value)
  .toLowerCase()
  .replace(/[.,]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

const normalizeSettings = (raw, base = DEFAULT_SETTINGS) => {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    freeShippingThreshold: toNonNegative(source.freeShippingThreshold, base.freeShippingThreshold),
    defaultCharge: toNonNegative(source.defaultCharge, base.defaultCharge),
    defaultWeightGrams: Math.max(1, Math.round(toNonNegative(source.defaultWeightGrams, base.defaultWeightGrams))),
    allowUnserviceableCheckout:
      source.allowUnserviceableCheckout === undefined
        ? base.allowUnserviceableCheckout
        : !(source.allowUnserviceableCheckout === false || source.allowUnserviceableCheckout === 'false')
  };
};

// ─── settings ──────────────────────────────────────────────────────────
const getSettings = async () => {
  const doc = await Config.findOne({ key: SETTINGS_KEY }).lean();
  return normalizeSettings(doc && doc.value ? doc.value : {});
};

const saveSettings = async (patch) => {
  const current = await getSettings();
  const next = normalizeSettings({ ...current, ...(patch || {}) }, current);
  await Config.findOneAndUpdate(
    { key: SETTINGS_KEY },
    { $set: { value: next } },
    { upsert: true, new: true, runValidators: true }
  );
  return next;
};

// ─── zones ─────────────────────────────────────────────────────────────
const getActiveZones = async () => DeliveryZone.find({ isActive: true })
  .sort({ priority: -1, updatedAt: -1 })
  .lean();

/**
 * Weight used for one unit of a product. Products may store their weight in
 * grams or kilograms; everything is converted to grams.
 */
const getItemWeightGrams = (product, settings) => {
  const s = normalizeSettings(settings || {});
  const raw = Number(product && product.weight);
  if (Number.isFinite(raw) && raw > 0) {
    const unit = normalize(product.weightUnit) === 'kg' ? 'kg' : 'g';
    return Math.max(1, Math.round(unit === 'kg' ? raw * 1000 : raw));
  }
  return Math.max(1, Math.round(s.defaultWeightGrams));
};

/**
 * Pick the most specific zone for an address.
 * Specificity: city (4) > state (2) > country (0). Priority breaks ties.
 */
const findMatchingZone = (zones, address) => {
  const country = normalize(address && address.country) || 'india';
  const state = normalize(address && address.state);
  const city = normalize(address && address.city);

  let best = null;
  (zones || []).forEach((zone) => {
    if (!zone || zone.isActive === false) return;

    const zoneCountry = normalize(zone.country) || 'india';
    if (zoneCountry !== country) return;

    const zoneState = normalize(zone.state);
    if (zoneState && zoneState !== state) return;

    const cities = (zone.cities || []).map(normalize).filter(Boolean);
    if (cities.length && (!city || !cities.includes(city))) return;

    let score = 0;
    if (zoneState) score += 2;
    if (cities.length) score += 4;

    const priority = Number(zone.priority) || 0;
    if (!best || score > best.score || (score === best.score && priority > best.priority)) {
      best = { zone, score, priority };
    }
  });

  return best ? best.zone : null;
};

const sortedSlabs = (zone) => [...((zone && zone.slabs) || [])].sort((a, b) => {
  const minDiff = (Number(a.minWeight) || 0) - (Number(b.minWeight) || 0);
  if (minDiff !== 0) return minDiff;
  const aMax = a.maxWeight == null || a.maxWeight === '' ? Infinity : Number(a.maxWeight);
  const bMax = b.maxWeight == null || b.maxWeight === '' ? Infinity : Number(b.maxWeight);
  return aMax - bMax;
});

const findSlabForWeight = (zone, weightGrams) => {
  const slabs = sortedSlabs(zone);
  const weight = Math.max(0, Number(weightGrams) || 0);
  for (const slab of slabs) {
    const min = Math.max(0, Number(slab.minWeight) || 0);
    const max = slab.maxWeight == null || slab.maxWeight === '' ? null : Number(slab.maxWeight);
    if (weight >= min && (max === null || !Number.isFinite(max) || weight <= max)) {
      return slab;
    }
  }
  return null;
};

const formatWeight = (grams) => {
  if (grams == null || grams === '') return 'Any';
  const n = Number(grams);
  if (!Number.isFinite(n)) return 'Any';
  if (n >= 1000) {
    const kg = n / 1000;
    return `${Number.isInteger(kg) ? kg : kg.toFixed(2).replace(/0$/, '')} kg`;
  }
  return `${Math.round(n)} g`;
};

const formatSlabLabel = (slab) => {
  if (!slab) return '';
  const min = Number(slab.minWeight) || 0;
  const max = slab.maxWeight == null || slab.maxWeight === '' ? null : Number(slab.maxWeight);
  return `${formatWeight(min)} – ${max === null ? '∞' : formatWeight(max)}`;
};

/**
 * Pure delivery calculation. Given the address, cart line weights and the
 * active zones, returns the authoritative shipping fee and a full breakdown
 * that the storefront can display.
 */
const calculateDeliveryQuote = ({ address, items, subtotal, zones, settings }) => {
  const s = normalizeSettings(settings || {});
  const safeSubtotal = Math.max(0, Number(subtotal) || 0);
  const totalWeightGrams = Math.round((items || []).reduce((sum, item) => {
    const weight = Math.max(0, Number(item && item.weightGrams) || 0);
    const qty = Math.max(0, Number(item && item.quantity) || 0);
    return sum + weight * qty;
  }, 0));

  const zone = findMatchingZone(zones || [], address || {});

  let freeShippingThreshold = s.freeShippingThreshold;
  if (zone && zone.freeShippingThreshold !== null && zone.freeShippingThreshold !== undefined) {
    freeShippingThreshold = toNonNegative(zone.freeShippingThreshold, 0);
  }

  let serviceable = true;
  let shippingFee = 0;
  let rateSource = 'zone';
  let slab = null;

  if (!zone && !s.allowUnserviceableCheckout) {
    serviceable = false;
    rateSource = 'unserviceable';
  } else if (totalWeightGrams === 0 && safeSubtotal === 0) {
    shippingFee = 0;
    rateSource = 'empty';
  } else if (!zone) {
    shippingFee = s.defaultCharge;
    rateSource = 'default';
  } else {
    slab = findSlabForWeight(zone, totalWeightGrams);
    if (slab) {
      shippingFee = Math.max(0, Number(slab.charge) || 0);
      rateSource = 'zone';
    } else {
      shippingFee = s.defaultCharge;
      rateSource = 'fallback';
    }
  }

  const freeShippingApplied = serviceable && freeShippingThreshold > 0 && safeSubtotal >= freeShippingThreshold;
  if (freeShippingApplied) shippingFee = 0;

  let note = '';
  if (!serviceable) {
    note = 'Delivery is not available to this location yet.';
  } else if (freeShippingApplied) {
    note = 'Free delivery applied.';
  } else if (rateSource === 'default') {
    note = 'Standard delivery rate (location outside configured zones).';
  } else if (rateSource === 'fallback') {
    note = 'Order is heavier than the configured slabs — the default delivery charge was applied.';
  } else if (zone) {
    note = `Delivery via ${zone.name}.`;
  }

  return {
    serviceable,
    currency: 'INR',
    subtotal: safeSubtotal,
    totalWeightGrams,
    totalWeightKg: Math.round(totalWeightGrams / 100) / 10,
    shippingFee,
    freeShippingApplied,
    freeShippingThreshold,
    rateSource,
    note,
    zone: zone
      ? {
        id: String(zone._id || zone.id || ''),
        name: zone.name,
        country: zone.country || 'India',
        state: zone.state || '',
        cities: Array.isArray(zone.cities) ? zone.cities : []
      }
      : null,
    slab: slab
      ? {
        id: String(slab._id || slab.id || ''),
        minWeight: Number(slab.minWeight) || 0,
        maxWeight: slab.maxWeight == null || slab.maxWeight === '' ? null : Number(slab.maxWeight),
        charge: Math.max(0, Number(slab.charge) || 0),
        label: formatSlabLabel(slab)
      }
      : null
  };
};

module.exports = {
  SETTINGS_KEY,
  DEFAULT_SETTINGS,
  INDIAN_STATES,
  COUNTRIES,
  normalize,
  normalizeSettings,
  getSettings,
  saveSettings,
  getActiveZones,
  getItemWeightGrams,
  findMatchingZone,
  findSlabForWeight,
  formatWeight,
  formatSlabLabel,
  calculateDeliveryQuote
};
