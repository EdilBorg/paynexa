const crypto = require('node:crypto');
const { authSecret } = require('../config/env');

function createCsrfToken(sessionToken) {
  return crypto.createHmac('sha256', authSecret).update(`csrf:${sessionToken}`).digest('base64url');
}

function verifyCsrfToken(sessionToken, token) {
  if (!sessionToken || typeof token !== 'string') return false;
  const expected = Buffer.from(createCsrfToken(sessionToken));
  const actual = Buffer.from(token);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

module.exports = { createCsrfToken, verifyCsrfToken };
