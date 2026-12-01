const jwt = require('jsonwebtoken');
const Customer = require('../models/Customer.model');

const generateToken = (customer) => {
  return jwt.sign(
    { id: customer._id, email: customer.email, type: 'customer' },
    process.env.JWT_SECRET,
    { expiresIn: process.env.CUSTOMER_JWT_EXPIRES_IN || '30d' }
  );
};

const sanitize = (customer) => ({
  id: customer._id,
  firstName: customer.firstName,
  lastName: customer.lastName,
  fullName: `${customer.firstName} ${customer.lastName}`.trim(),
  email: customer.email,
  phone: customer.phone,
  addresses: customer.addresses || [],
  isActive: customer.isActive,
});

/**
 * POST /api/shop/auth/register
 */
exports.register = async (req, res) => {
  try {
    const { firstName, lastName, email, phone, password } = req.body;

    if (!firstName || !lastName || !email || !phone || !password) {
      return res.status(400).json({ success: false, error: 'All fields are required.' });
    }

    if (String(password).length < 6) {
      return res.status(400).json({ success: false, error: 'Password must be at least 6 characters.' });
    }

    const existing = await Customer.findOne({ email: email.toLowerCase().trim() });
    if (existing) {
      return res.status(409).json({ success: false, error: 'An account with this email already exists.' });
    }

    const customer = await Customer.create({
      firstName: firstName.trim(),
      lastName: lastName.trim(),
      email: email.toLowerCase().trim(),
      phone: phone.trim(),
      password,
    });

    const token = generateToken(customer);

    res.status(201).json({
      success: true,
      message: 'Account created successfully.',
      token,
      customer: sanitize(customer),
    });
  } catch (error) {
    console.error('Customer Register Error:', error);
    if (error.code === 11000) {
      return res.status(409).json({ success: false, error: 'An account with this email already exists.' });
    }
    res.status(500).json({ success: false, error: 'Registration failed. Please try again.' });
  }
};

/**
 * POST /api/shop/auth/login
 */
exports.login = async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ success: false, error: 'Email and password are required.' });
    }

    const customer = await Customer.findOne({ email: email.toLowerCase().trim() }).select('+password');

    if (!customer) {
      return res.status(401).json({ success: false, error: 'Invalid email or password.' });
    }

    if (!customer.isActive) {
      return res.status(403).json({ success: false, error: 'Account deactivated. Please contact support.' });
    }

    const isMatch = await customer.comparePassword(password);
    if (!isMatch) {
      return res.status(401).json({ success: false, error: 'Invalid email or password.' });
    }

    customer.lastLogin = new Date();
    await customer.save();

    const token = generateToken(customer);

    res.json({
      success: true,
      message: 'Logged in successfully.',
      token,
      customer: sanitize(customer),
    });
  } catch (error) {
    console.error('Customer Login Error:', error);
    res.status(500).json({ success: false, error: 'Login failed. Please try again.' });
  }
};

/**
 * GET /api/shop/auth/me
 */
exports.getMe = async (req, res) => {
  res.json({ success: true, customer: sanitize(req.customer) });
};

/**
 * PUT /api/shop/auth/profile
 */
exports.updateProfile = async (req, res) => {
  try {
    const { firstName, lastName, phone } = req.body;
    const customer = await Customer.findById(req.customer._id);
    if (!customer) {
      return res.status(404).json({ success: false, error: 'Account not found.' });
    }

    if (firstName) customer.firstName = firstName.trim();
    if (lastName) customer.lastName = lastName.trim();
    if (phone) customer.phone = phone.trim();

    await customer.save();
    res.json({ success: true, message: 'Profile updated.', customer: sanitize(customer) });
  } catch (error) {
    console.error('Customer Update Profile Error:', error);
    res.status(500).json({ success: false, error: 'Failed to update profile.' });
  }
};

/**
 * POST /api/shop/auth/addresses
 */
exports.addAddress = async (req, res) => {
  try {
    const { label, fullName, phone, addressLine1, addressLine2, city, state, pincode, isDefault } = req.body;

    if (!addressLine1 || !city || !state || !pincode) {
      return res.status(400).json({ success: false, error: 'Address line, city, state and pincode are required.' });
    }

    const customer = await Customer.findById(req.customer._id);
    if (!customer) {
      return res.status(404).json({ success: false, error: 'Account not found.' });
    }

    const makeDefault = isDefault === true || isDefault === 'true' || customer.addresses.length === 0;
    if (makeDefault) {
      customer.addresses.forEach(a => { a.isDefault = false; });
    }

    customer.addresses.push({
      label: label || 'Home',
      fullName: fullName || `${customer.firstName} ${customer.lastName}`.trim(),
      phone: phone || customer.phone,
      addressLine1,
      addressLine2: addressLine2 || '',
      city,
      state,
      pincode,
      isDefault: makeDefault,
    });

    await customer.save();
    res.status(201).json({ success: true, message: 'Address added.', customer: sanitize(customer) });
  } catch (error) {
    console.error('Customer Add Address Error:', error);
    res.status(500).json({ success: false, error: 'Failed to add address.' });
  }
};

/**
 * PUT /api/shop/auth/addresses/:addressId/default
 */
exports.setDefaultAddress = async (req, res) => {
  try {
    const customer = await Customer.findById(req.customer._id);
    if (!customer) {
      return res.status(404).json({ success: false, error: 'Account not found.' });
    }

    const address = customer.addresses.id(req.params.addressId);
    if (!address) {
      return res.status(404).json({ success: false, error: 'Address not found.' });
    }

    customer.addresses.forEach(a => { a.isDefault = false; });
    address.isDefault = true;
    await customer.save();

    res.json({ success: true, message: 'Default address updated.', customer: sanitize(customer) });
  } catch (error) {
    console.error('Customer Set Default Address Error:', error);
    res.status(500).json({ success: false, error: 'Failed to update address.' });
  }
};

/**
 * DELETE /api/shop/auth/addresses/:addressId
 */
exports.deleteAddress = async (req, res) => {
  try {
    const customer = await Customer.findById(req.customer._id);
    if (!customer) {
      return res.status(404).json({ success: false, error: 'Account not found.' });
    }

    const address = customer.addresses.id(req.params.addressId);
    if (!address) {
      return res.status(404).json({ success: false, error: 'Address not found.' });
    }

    address.deleteOne();
    await customer.save();

    res.json({ success: true, message: 'Address removed.', customer: sanitize(customer) });
  } catch (error) {
    console.error('Customer Delete Address Error:', error);
    res.status(500).json({ success: false, error: 'Failed to remove address.' });
  }
};
