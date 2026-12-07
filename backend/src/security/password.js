const crypto = require('node:crypto');

const KEY_LENGTH = 64;
const SCRYPT_OPTIONS = { N: 16_384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 };

function derive(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, KEY_LENGTH, SCRYPT_OPTIONS, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('base64url');
  const key = await derive(password, salt);
  return `scrypt$${salt}$${key.toString('base64url')}`;
}

async function verifyPassword(password, encoded) {
  const [algorithm, salt, encodedKey] = String(encoded).split('$');
  if (algorithm !== 'scrypt' || !salt || !encodedKey) return false;
  try {
    const expected = Buffer.from(encodedKey, 'base64url');
    const actual = await derive(password, salt);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

module.exports = { hashPassword, verifyPassword };
