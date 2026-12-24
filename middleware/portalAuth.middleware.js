const jwt = require('jsonwebtoken');

const TOKEN_TYPE = 'parent';

/** Token issued to a parent at portal login. It is tied to one student. */
const signPortalToken = (studentId) =>
  jwt.sign({ sid: String(studentId), type: TOKEN_TYPE }, process.env.JWT_SECRET, {
    expiresIn: process.env.PORTAL_JWT_EXPIRES_IN || '30d',
  });

/**
 * Middleware factory: require a valid parent token, and require that the
 * student being read or changed is the one the token was issued for.
 *
 * @param {(req) => string} getStudentId picks the target student ID from the request
 */
const protectParent = (getStudentId) => (req, res, next) => {
  const [scheme, token] = (req.headers.authorization || '').split(' ');
  if (scheme !== 'Bearer' || !token) {
    return res.status(401).json({ success: false, error: 'Please log in to the parent portal.' });
  }

  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch (err) {
    return res.status(401).json({ success: false, error: 'Session expired. Please log in again.' });
  }

  if (decoded.type !== TOKEN_TYPE || !decoded.sid) {
    return res.status(401).json({ success: false, error: 'Invalid token for this resource.' });
  }
  if (String(getStudentId(req) || '') !== decoded.sid) {
    return res.status(403).json({ success: false, error: 'Access denied.' });
  }
  next();
};

module.exports = { signPortalToken, protectParent };
