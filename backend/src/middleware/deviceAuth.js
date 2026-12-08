const { hashCredential } = require('../domain/deviceContracts');

function deviceAuthenticate(deviceRepository) {
  return async (request, response, next) => {
    try {
      const header = request.get('authorization') || '';
      const match = /^Device\s+([^\s]+)$/.exec(header);
      if (!match) return response.status(401).json({ error: 'Autenticação do dispositivo necessária.' });
      const device = await deviceRepository.findByCredentialHash(hashCredential(match[1]));
      if (!device || device.status !== 'ACTIVE') return response.status(401).json({ error: 'Credencial do dispositivo inválida.' });
      await deviceRepository.touchLastSeen?.(device.id);
      request.device = { id: device.id, ownerId: device.owner_id ?? device.ownerId, status: device.status };
      return next();
    } catch (error) { return next(error); }
  };
}

module.exports = { deviceAuthenticate };
