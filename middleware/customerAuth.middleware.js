const jwt = require('jsonwebtoken');
const Customer = require('../models/Customer.model');

/**
 * Middleware: Verify JWT token for customer and attach to req
 */
const protectCustomer = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, error: 'Unauthorized. No token provided.' });
    }

    const token = authHeader.split(' ')[1];

    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (err) {
      if (err.name === 'TokenExpiredError') {
        return res.status(401).json({ success: false, error: 'Token expired. Please log in again.' });
      }
      return res.status(401).json({ success: false, error: 'Invalid token.' });
    }

    const customer = await Customer.findById(decoded.id).select('-password');
    if (!customer || !customer.isActive) {
      return res.status(401).json({ success: false, error: 'Customer account not found or deactivated.' });
    }
    if (decoded.type && decoded.type !== 'customer') {
      return res.status(401).json({ success: false, error: 'Invalid token for this resource.' });
    }

    req.customer = customer;
    next();
  } catch (error) {
    console.error('Customer auth middleware error:', error);
    res.status(500).json({ success: false, error: 'Authentication failed.' });
  }
};

module.exports = { protectCustomer };
