const crypto = require('node:crypto');

const DEVICE_STATUSES = Object.freeze({ ACTIVE: 'ACTIVE', REVOKED: 'REVOKED' });
const DEVICE_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;

function validationError(message) { return Object.assign(new Error(message), { statusCode: 400 }); }

function validateDeviceRegistration(input = {}) {
  if (Object.keys(input).some((key) => !['externalReference', 'displayName'].includes(key))) throw validationError('Campo de dispositivo não permitido.');
  const externalReference = typeof input.externalReference === 'string' ? input.externalReference.trim() : '';
  const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : '';
  if (!DEVICE_REFERENCE.test(externalReference)) throw validationError('Referência externa do dispositivo inválida.');
  if (displayName.length < 2 || displayName.length > 120) throw validationError('Nome do dispositivo inválido.');
  return { externalReference, displayName };
}

function validateDeviceUpdate(input = {}) {
  if (Object.keys(input).some((key) => key !== 'displayName')) throw validationError('Campo de dispositivo não permitido.');
  const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : '';
  if (displayName.length < 2 || displayName.length > 120) throw validationError('Nome do dispositivo inválido.');
  return { displayName };
}

function generateCredential() { return crypto.randomBytes(32).toString('base64url'); }
function hashCredential(secret) { return crypto.createHash('sha256').update(secret).digest('hex'); }

function toDeviceResponse(device) {
  return {
    id: device.id,
    ownerId: device.owner_id ?? device.ownerId,
    externalReference: device.external_reference ?? device.externalReference,
    displayName: device.display_name ?? device.displayName,
    status: device.status,
    lastSeenAt: device.last_seen_at ?? device.lastSeenAt ?? null,
    createdAt: device.created_at ?? device.createdAt,
    updatedAt: device.updated_at ?? device.updatedAt
  };
}

module.exports = { DEVICE_STATUSES, validateDeviceRegistration, validateDeviceUpdate, generateCredential, hashCredential, toDeviceResponse };
