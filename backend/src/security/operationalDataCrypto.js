const crypto = require('node:crypto');

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const KEY_BYTES = 32;
const TAG_BYTES = 16;

function configurationError() {
  return Object.assign(new Error('A chave de encriptação das operações não está configurada corretamente.'), { statusCode: 503 });
}

function encryptionKey() {
  const value = process.env.OPERATIONS_ENCRYPTION_KEY || '';
  let key = null;
  if (/^[0-9a-fA-F]{64}$/.test(value)) key = Buffer.from(value, 'hex');
  else if (value) {
    try { key = Buffer.from(value, 'base64'); } catch { key = null; }
  }
  if (!key || key.length !== KEY_BYTES) throw configurationError();
  return key;
}

function serialize(value) { return Buffer.from(JSON.stringify(value), 'utf8'); }

function encryptOperationalData(value) {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(serialize(value)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
}

function decryptOperationalData(payload) {
  if (!payload) return null;
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  if (data.length <= IV_BYTES + TAG_BYTES) throw new Error('Dados operacionais encriptados inválidos.');
  const iv = data.subarray(0, IV_BYTES);
  const tag = data.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const encrypted = data.subarray(IV_BYTES + TAG_BYTES);
  const decipher = crypto.createDecipheriv(ALGORITHM, encryptionKey(), iv);
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8'));
}

function fingerprintOperationalData(value) {
  if (!value) return null;
  return crypto.createHmac('sha256', encryptionKey()).update(serialize(value)).digest();
}

module.exports = { encryptOperationalData, decryptOperationalData, fingerprintOperationalData };
