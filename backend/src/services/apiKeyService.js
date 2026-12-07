const { createApiKey } = require('../security/apiKey');

function conflict(message) { return Object.assign(new Error(message), { statusCode: 409 }); }

function createApiKeyService({ userRepository }) {
  return {
    async status(userId) {
      const record = await userRepository.getApiKeyStatus(userId);
      return record ? { configured: record.status === 'ACTIVE', keyPrefix: record.key_prefix, status: record.status, createdAt: record.created_at, revokedAt: record.revoked_at } : { configured: false, keyPrefix: null, status: null, createdAt: null, revokedAt: null };
    },
    async generate(user) {
      if (user.status !== 'ACTIVE') throw Object.assign(new Error('A conta não está ativa.'), { statusCode: 403 });
      const current = await userRepository.getApiKeyStatus(user.id);
      if (current?.status === 'ACTIVE') throw conflict('Já existe uma API key ativa. Revogue-a antes de gerar uma substituta.');
      const generated = createApiKey();
      const record = await userRepository.createApiKey({ userId: user.id, keyPrefix: generated.keyPrefix, keySalt: generated.keySalt, keyHash: generated.keyHash });
      return { apiKey: generated.apiKey, keyPrefix: record.key_prefix, status: record.status, createdAt: record.created_at };
    },
    async revoke(user) {
      if (user.status !== 'ACTIVE') throw Object.assign(new Error('A conta não está ativa.'), { statusCode: 403 });
      const record = await userRepository.revokeApiKey(user.id);
      return { revoked: Boolean(record), status: 'REVOKED', revokedAt: record?.revoked_at || null };
    }
  };
}

module.exports = { createApiKeyService };
