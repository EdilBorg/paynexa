const { parseBearerToken, verifyApiKey } = require('../security/apiKey');

function apiKeyAuth(userRepository, { required = false } = {}) {
  return async (request, response, next) => {
    const rawKey = parseBearerToken(request.get('authorization'));
    if (!rawKey) return required ? response.status(401).json({ error: 'API key Bearer necessária.' }) : next('route');
    try {
      const prefix = rawKey.slice(0, 17);
      const candidates = await userRepository.findActiveApiKeyByPrefix(prefix);
      const credential = candidates.find((item) => verifyApiKey(rawKey, item.key_hash, item.key_salt));
      if (!credential) return response.status(401).json({ error: 'Credenciais de integração inválidas.' });
      if (credential.user_status !== 'ACTIVE') return response.status(403).json({ error: 'A conta não está ativa.' });
      request.user = { id: credential.user_id, name: credential.name, email: credential.email, role: credential.role, status: credential.user_status };
      request.apiKeyId = credential.id;
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

module.exports = { apiKeyAuth };
