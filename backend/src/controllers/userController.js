const ALLOWED_STATUSES = new Set(['PENDING', 'ACTIVE', 'SUSPENDED']);
const { validateEmolaNumber } = require('../security/validation');
const { createApiKeyService } = require('../services/apiKeyService');

function publicSettings(settings = {}) {
  return { emolaNumber: typeof settings.emola_number === 'string' ? settings.emola_number : null };
}

function controller({ userRepository, auditRepository }) {
  const apiKeyService = createApiKeyService({ userRepository });
  return {
    async list(_request, response, next) {
      try {
        return response.json({ users: await userRepository.list() });
      } catch (error) {
        return next(error);
      }
    },
    async updateStatus(request, response, next) {
      try {
        const { status } = request.body || {};
        if (!ALLOWED_STATUSES.has(status)) return response.status(400).json({ error: 'Estado inválido.' });
        const audit = {
          actorUserId: request.user.id,
          action: `USER_STATUS_${status}`,
          entityType: 'USER',
          details: { status }
        };
        const user = typeof userRepository.updateStatusWithAudit === 'function'
          ? await userRepository.updateStatusWithAudit(request.params.id, status, audit)
          : await (async () => {
            const updated = await userRepository.updateStatus(request.params.id, status);
            if (!updated) return null;
            await auditRepository.record({ ...audit, targetUserId: updated.id, entityId: updated.id });
            return updated;
          })();
        if (!user) return response.status(404).json({ error: 'Utilizador não encontrado.' });
        return response.json({ user });
      } catch (error) {
        return next(error);
      }
    },
    updateOwnProfile(request, response) {
      const body = request.body || {};
      if (Object.prototype.hasOwnProperty.call(body, 'role') || Object.prototype.hasOwnProperty.call(body, 'status')) {
        return response.status(403).json({ error: 'Não é permitido alterar role ou estado.' });
      }
      return response.status(400).json({ error: 'Nenhuma alteração de perfil disponível nesta etapa.' });
    },
    async getOwnSettings(request, response, next) {
      try {
        const settings = await userRepository.getSettings(request.user.id);
        return response.json({ settings: publicSettings(settings) });
      } catch (error) {
        return next(error);
      }
    },
    async updateOwnSettings(request, response, next) {
      try {
        const emolaNumber = validateEmolaNumber(request.body?.emolaNumber);
        const settings = await userRepository.updateEmolaNumber(request.user.id, emolaNumber);
        return response.json({ settings: publicSettings(settings) });
      } catch (error) {
        return next(error);
      }
    },
    async deleteOwnEmolaNumber(request, response, next) {
      try {
        const settings = await userRepository.clearEmolaNumber(request.user.id);
        return response.json({ settings: publicSettings(settings) });
      } catch (error) {
        return next(error);
      }
    },
    async getOwnApiKey(request, response, next) {
      try { return response.json({ apiKey: await apiKeyService.status(request.user.id) }); } catch (error) { return next(error); }
    },
    async createOwnApiKey(request, response, next) {
      try { return response.status(201).json({ apiKey: await apiKeyService.generate(request.user) }); } catch (error) { return next(error); }
    },
    async revokeOwnApiKey(request, response, next) {
      try { return response.json({ apiKey: await apiKeyService.revoke(request.user) }); } catch (error) { return next(error); }
    }
  };
}

module.exports = controller;
