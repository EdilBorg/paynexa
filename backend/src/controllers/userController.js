const ALLOWED_STATUSES = new Set(['PENDING', 'ACTIVE', 'SUSPENDED']);

function controller({ userRepository, auditRepository }) {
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
        const user = await userRepository.updateStatus(request.params.id, status);
        if (!user) return response.status(404).json({ error: 'Utilizador não encontrado.' });
        await auditRepository.record({
          actorUserId: request.user.id,
          targetUserId: user.id,
          action: `USER_STATUS_${status}`,
          entityType: 'USER',
          entityId: user.id,
          details: { status }
        });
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
    }
  };
}

module.exports = controller;
