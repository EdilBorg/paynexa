const { validateDeviceRegistration, validateDeviceUpdate, generateCredential, hashCredential, toDeviceResponse } = require('../domain/deviceContracts');

function createDeviceService({ deviceRepository, auditRepository }) {
  async function audit(entry) { try { await auditRepository.record(entry); } catch { /* Provisionamento não fica inconsistente por falha de auditoria. */ } }
  return {
    async provision(user, input) {
      const values = validateDeviceRegistration(input); const provisioningSecret = generateCredential();
      const device = await deviceRepository.create({ ownerId: user.id, ...values, credentialHash: hashCredential(provisioningSecret) });
      await audit({ actorUserId: user.id, targetUserId: user.id, action: 'DEVICE_PROVISIONED', entityType: 'DEVICE', entityId: device.id });
      return { device: toDeviceResponse(device), provisioningSecret };
    },
    async list(user) { return (await deviceRepository.listForUser(user)).map(toDeviceResponse); },
    async get(user, id) {
      const device = await deviceRepository.findForUser(id, user); if (!device) throw Object.assign(new Error('Dispositivo não encontrado.'), { statusCode: 404 }); return toDeviceResponse(device);
    },
    async update(user, id, input) {
      const values = validateDeviceUpdate(input); const device = await deviceRepository.updateForUser(id, user, values); if (!device) throw Object.assign(new Error('Dispositivo não encontrado.'), { statusCode: 404 });
      await audit({ actorUserId: user.id, targetUserId: device.owner_id, action: 'DEVICE_UPDATED', entityType: 'DEVICE', entityId: device.id }); return toDeviceResponse(device);
    },
    async revoke(user, id) {
      const device = await deviceRepository.revokeForUser(id, user); if (!device) throw Object.assign(new Error('Dispositivo não encontrado.'), { statusCode: 404 });
      await audit({ actorUserId: user.id, targetUserId: device.owner_id, action: 'DEVICE_REVOKED', entityType: 'DEVICE', entityId: device.id }); return toDeviceResponse(device);
    }
  };
}

module.exports = { createDeviceService };
