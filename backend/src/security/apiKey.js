const crypto = require('node:crypto');

const API_KEY_PREFIX = 'pnx_live_';
const KEY_BYTES = 32;
const HASH_BYTES = 32;

function createApiKey() {
  const secret = crypto.randomBytes(KEY_BYTES).toString('base64url');
  const apiKey = `${API_KEY_PREFIX}${secret}`;
  const keySalt = crypto.randomBytes(16);
  const keyHash = crypto.scryptSync(apiKey, keySalt, HASH_BYTES);
  return { apiKey, keyPrefix: apiKey.slice(0, API_KEY_PREFIX.length + 8), keySalt, keyHash };
}

function verifyApiKey(apiKey, keyHash, keySalt) {
  if (typeof apiKey !== 'string' || !Buffer.isBuffer(keyHash) || !Buffer.isBuffer(keySalt)) return false;
  const candidate = crypto.scryptSync(apiKey, keySalt, keyHash.length);
  return candidate.length === keyHash.length && crypto.timingSafeEqual(candidate, keyHash);
}

function parseBearerToken(header) {
  if (typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+([^\s]+)$/i);
  return match?.[1] || null;
}

module.exports = { createApiKey, verifyApiKey, parseBearerToken };
