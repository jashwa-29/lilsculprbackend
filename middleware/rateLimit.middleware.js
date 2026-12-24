const rateLimit = require('express-rate-limit');

/** Slows down password / phone-number guessing. Only failed attempts count. */
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many failed attempts. Please try again in 15 minutes.' },
});

module.exports = { loginLimiter };
