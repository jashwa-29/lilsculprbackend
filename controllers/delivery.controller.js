const DeliveryZone = require('../models/DeliveryZone.model');
const Cart = require('../models/Cart.model');
const delivery = require('../services/delivery.service');

const trim = (value) => String(value == null ? '' : value).trim();

const canonicalState = (value) => {
  const raw = trim(value);
  if (!raw) return '';
  const match = delivery.INDIAN_STATES.find((state) => state.toLowerCase() === raw.toLowerCase());
  return match || raw;
};

const canonicalCountry = (value) => {
  const raw = trim(value) || 'India';
  const match = delivery.COUNTRIES.find((country) => country.toLowerCase() === raw.toLowerCase());
  return match || raw;
};

const parseCities = (value) => {
  let list = value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      list = Array.isArray(parsed) ? parsed : value.split(',');
    } catch (e) {
      list = value.split(',');
    }
  }
  if (!Array.isArray(list)) list = [];

  const seen = new Set();
  const cities = [];
  list.forEach((city) => {
    const clean = trim(city);
    const key = clean.toLowerCase();
    if (clean && !seen.has(key)) {
      seen.add(key);
      cities.push(clean);
    }
  });
  return cities;
};

const parseSlabs = (value) => {
  let list = value;
  if (typeof value === 'string') {
    try {
      list = JSON.parse(value);
    } catch (e) {
      throw new Error('Weight slabs are not valid JSON.');
    }
  }
  if (!Array.isArray(list)) throw new Error('At least one weight slab is required.');

  if (list.length === 0) throw new Error('At least one weight slab is required.');

  const slabs = list.map((slab, index) => {
    const min = Number(slab && slab.minWeight);
    const rawMax = slab && slab.maxWeight;
    const max = rawMax === '' || rawMax === null || rawMax === undefined ? null : Number(rawMax);
    const charge = Number(slab && slab.charge);

    if (!Number.isFinite(min) || min < 0) {
      throw new Error(`Slab ${index + 1}: "from" weight must be 0 or more.`);
    }
    if (max !== null && (!Number.isFinite(max) || max <= min)) {
      throw new Error(`Slab ${index + 1}: "up to" weight must be greater than the "from" weight.`);
    }
    if (!Number.isFinite(charge) || charge < 0) {
      throw new Error(`Slab ${index + 1}: charge must be 0 or more.`);
    }
    return {
      minWeight: Math.round(min),
      maxWeight: max === null ? null : Math.round(max),
      charge: Math.round(charge)
    };
  });

  slabs.sort((a, b) => a.minWeight - b.minWeight);

  for (let i = 1; i < slabs.length; i += 1) {
    const previous = slabs[i - 1];
    if (previous.maxWeight === null) {
      throw new Error('Only the last weight slab can have no upper limit.');
    }
    if (slabs[i].minWeight < previous.maxWeight) {
      throw new Error(`Slabs overlap between ${previous.maxWeight}g and ${slabs[i].minWeight}g. Adjust the ranges.`);
    }
  }

  return slabs;
};

const buildZonePayload = (body = {}) => {
  const name = trim(body.name);
  if (!name) throw new Error('Zone name is required.');

  const country = canonicalCountry(body.country);
  const state = canonicalState(body.state);
  const cities = parseCities(body.cities);

  if (cities.length && !state) {
    throw new Error('Choose a state before adding cities to a zone.');
  }

  const slabs = parseSlabs(body.slabs);

  let freeShippingThreshold = null;
  if (body.freeShippingThreshold !== '' && body.freeShippingThreshold !== null && body.freeShippingThreshold !== undefined) {
    const threshold = Number(body.freeShippingThreshold);
    if (!Number.isFinite(threshold) || threshold < 0) {
      throw new Error('Free-shipping threshold must be 0 or more.');
    }
    freeShippingThreshold = Math.round(threshold);
  }

  return {
    name,
    country,
    state,
    cities,
    slabs,
    freeShippingThreshold,
    isActive: !(body.isActive === false || body.isActive === 'false'),
    priority: Number.isFinite(Number(body.priority)) ? Number(body.priority) : 0,
    notes: trim(body.notes)
  };
};

const publicZone = (zone) => ({
  _id: zone._id,
  name: zone.name,
  country: zone.country,
  state: zone.state,
  cities: zone.cities || [],
  slabs: (zone.slabs || []).map((slab) => ({
    _id: slab._id,
    minWeight: slab.minWeight,
    maxWeight: slab.maxWeight == null ? null : slab.maxWeight,
    charge: slab.charge,
    label: delivery.formatSlabLabel(slab)
  })),
  freeShippingThreshold: zone.freeShippingThreshold == null ? null : zone.freeShippingThreshold,
  isActive: zone.isActive !== false,
  priority: zone.priority || 0,
  notes: zone.notes || '',
  createdAt: zone.createdAt,
  updatedAt: zone.updatedAt
});

// ─── PUBLIC / CUSTOMER ────────────────────────────────────────────────

/**
 * GET /api/shop/delivery/config
 * Public: global delivery settings + the state list used by checkout.
 */
exports.getPublicConfig = async (req, res) => {
  try {
    const settings = await delivery.getSettings();
    res.json({
      success: true,
      settings,
      states: delivery.INDIAN_STATES,
      countries: delivery.COUNTRIES
    });
  } catch (error) {
    console.error('Get Delivery Config Error:', error);
    res.status(500).json({ success: false, error: 'Failed to load delivery settings.' });
  }
};

/**
 * POST /api/shop/delivery/quote
 * Customer: live quote for the current cart + a delivery address.
 */
exports.getCartQuote = async (req, res) => {
  try {
    const body = req.body || {};
    const address = {
      country: body.country || 'India',
      state: body.state || '',
      city: body.city || '',
      pincode: body.pincode || ''
    };

    const cart = await Cart.findOne({ customer: req.customer._id }).populate('items.product');
    const settings = await delivery.getSettings();
    const zones = await delivery.getActiveZones();

    const lineItems = [];
    let subtotal = 0;
    (cart ? cart.items : []).forEach((item) => {
      const product = item.product;
      if (!product || product.isActive === false) return;
      const price = Number(item.price) || Number(product.price) || 0;
      const quantity = Math.max(0, Number(item.quantity) || 0);
      subtotal += price * quantity;
      lineItems.push({
        weightGrams: delivery.getItemWeightGrams(product, settings),
        quantity
      });
    });

    const quote = delivery.calculateDeliveryQuote({
      address,
      items: lineItems,
      subtotal,
      zones,
      settings
    });

    res.json({ success: true, quote });
  } catch (error) {
    console.error('Get Delivery Quote Error:', error);
    res.status(500).json({ success: false, error: 'Failed to calculate delivery charges.' });
  }
};

// ─── ADMIN ────────────────────────────────────────────────────────────

/**
 * GET /api/delivery/admin/settings
 */
exports.getAdminSettings = async (req, res) => {
  try {
    const settings = await delivery.getSettings();
    res.json({
      success: true,
      settings,
      states: delivery.INDIAN_STATES,
      countries: delivery.COUNTRIES
    });
  } catch (error) {
    console.error('Get Delivery Admin Settings Error:', error);
    res.status(500).json({ success: false, error: 'Failed to load delivery settings.' });
  }
};

/**
 * PUT /api/delivery/admin/settings
 */
exports.updateAdminSettings = async (req, res) => {
  try {
    const settings = await delivery.saveSettings(req.body || {});
    res.json({ success: true, message: 'Delivery settings saved.', settings });
  } catch (error) {
    console.error('Update Delivery Settings Error:', error);
    res.status(500).json({ success: false, error: 'Failed to save delivery settings.' });
  }
};

/**
 * GET /api/delivery/admin/zones
 */
exports.listZones = async (req, res) => {
  try {
    const zones = await DeliveryZone.find()
      .sort({ country: 1, state: 1, priority: -1, name: 1 })
      .lean();
    res.json({ success: true, data: zones.map(publicZone) });
  } catch (error) {
    console.error('List Delivery Zones Error:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch delivery zones.' });
  }
};

/**
 * POST /api/delivery/admin/zones
 */
exports.createZone = async (req, res) => {
  try {
    const payload = buildZonePayload(req.body);
    const zone = await DeliveryZone.create(payload);
    res.status(201).json({
      success: true,
      message: 'Delivery zone created.',
      data: publicZone(zone)
    });
  } catch (error) {
    console.error('Create Delivery Zone Error:', error.message);
    res.status(400).json({ success: false, error: error.message || 'Failed to create delivery zone.' });
  }
};

/**
 * PUT /api/delivery/admin/zones/:id
 */
exports.updateZone = async (req, res) => {
  try {
    const existing = await DeliveryZone.findById(req.params.id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Delivery zone not found.' });
    }
    const payload = buildZonePayload(req.body);
    Object.assign(existing, payload);
    await existing.save();
    res.json({
      success: true,
      message: 'Delivery zone updated.',
      data: publicZone(existing)
    });
  } catch (error) {
    console.error('Update Delivery Zone Error:', error.message);
    res.status(400).json({ success: false, error: error.message || 'Failed to update delivery zone.' });
  }
};

/**
 * DELETE /api/delivery/admin/zones/:id
 */
exports.deleteZone = async (req, res) => {
  try {
    const zone = await DeliveryZone.findByIdAndDelete(req.params.id);
    if (!zone) {
      return res.status(404).json({ success: false, error: 'Delivery zone not found.' });
    }
    res.json({ success: true, message: 'Delivery zone deleted.' });
  } catch (error) {
    console.error('Delete Delivery Zone Error:', error);
    res.status(500).json({ success: false, error: 'Failed to delete delivery zone.' });
  }
};

/**
 * POST /api/delivery/admin/preview
 * Admin: test the engine without touching the cart.
 */
exports.previewQuote = async (req, res) => {
  try {
    const body = req.body || {};
    const settings = await delivery.getSettings();
    const zones = await delivery.getActiveZones();

    let weightGrams = Number(body.weightGrams);
    if (!Number.isFinite(weightGrams) || weightGrams <= 0) {
      const weightKg = Number(body.weightKg);
      weightGrams = Number.isFinite(weightKg) && weightKg > 0 ? Math.round(weightKg * 1000) : 0;
    }
    if (weightGrams <= 0) weightGrams = settings.defaultWeightGrams;

    const subtotal = Math.max(0, Number(body.subtotal) || 0);

    const quote = delivery.calculateDeliveryQuote({
      address: {
        country: body.country || 'India',
        state: body.state || '',
        city: body.city || ''
      },
      items: [{ weightGrams, quantity: 1 }],
      subtotal,
      zones,
      settings
    });

    res.json({ success: true, quote });
  } catch (error) {
    console.error('Preview Delivery Quote Error:', error);
    res.status(500).json({ success: false, error: 'Failed to calculate delivery charges.' });
  }
};
