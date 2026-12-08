# Paynexa

Plataforma de gestão e processamento de operações. A Fase 2 cobre a integração com dispositivos Android para processamento de operações N/S → O1 → O2 → PHONE.

## Arquitetura atual

```text
frontend/public (HTML, CSS, JavaScript vanilla)
        ↓ fetch / cookies HttpOnly / X-CSRF-Token
Express → routes → middleware → controllers → repositories → PostgreSQL
                                   ├── security
                                   ├── domain/integrationOperationContracts
                                   ├── redisDeviceTaskQueue
                                   └── auditRepository
```

O PostgreSQL é a persistência das operações, entregas, outbox e limpeza. O Redis é a fila de execução das tarefas Android. Workers separados processam entregas e limpeza.

## Funcionalidades da Fase 2

- Sequência obrigatória de operações: N/S → O1 → O2 → PHONE
- Cada etapa só avança após a entrega Android anterior estar `COMPLETED`
- O2 e PHONE são criados juntos na etapa 3, mas PHONE só é encaminhado após O2 `COMPLETED`
- Isolamento total entre comerciantes e dispositivos
- Idempotência por `Idempotency-Key` em cada etapa
- Outbox PostgreSQL com retry exponencial e dead-letter
- Fila Redis com lease, recovery, TTL e limpeza automática
- Limpeza automática de dados operacionais (N, S, O1, O2, PHONE) ao concluir ou falhar definitivamente
- Dashboard administrativo e operacional com agregações
- Histórico paginado com pesquisa, filtros, ordenação e detalhes

## Fluxo de Operações

1. **Pedido 1 — N e S**: `POST /api/integrations/operations`
2. **Pedido 2 — O1**: `POST /api/integrations/operations/:operationId/stage-2` (requer N/S `COMPLETED`)
3. **Pedido 3 — O2 e PHONE**: `POST /api/integrations/operations/:operationId/stage-3` (requer O1 `COMPLETED`)
   - Cria duas tarefas independentes: O2 e PHONE
   - PHONE só é encaminhado ao Android após O2 `COMPLETED`

## Rotas principais

- `GET /health` — verificação técnica
- `POST /api/auth/register` — registo de conta
- `POST /api/auth/login` — autenticação
- `POST /api/auth/logout` — logout protegido por CSRF
- `GET /api/auth/me` — sessão atual
- `GET /api/auth/csrf` — token CSRF da sessão autenticada
- `GET /api/users` — utilizadores para administrador ativo
- `PATCH /api/users/:id/status` — alteração administrativa de estado
- `POST /api/integrations/operations` — criação de operação (N/S)
- `POST /api/integrations/operations/:operationId/stage-2` — submissão O1
- `POST /api/integrations/operations/:operationId/stage-3` — submissão O2 + PHONE
- `GET /api/integrations/operations/:operationId/status` — estado da operação
- `GET /api/integrations/operations` — lista de operações
- `GET /api/integrations/operations/:operationId/events` — eventos da operação
- `DELETE /api/integrations/operations/:operationId/data` — eliminação de dados operacionais
- `GET /api/device/tasks/next` — polling autenticado do dispositivo
- `POST /api/device/tasks/:taskId/received` — confirmação de receção
- `POST /api/device/tasks/:taskId/completed` — confirmação de conclusão
- `POST /api/device/tasks/:taskId/failed` — comunicação de falha e retry controlado
- `GET /api/dashboard/admin` — indicadores globais para administrador
- `GET /api/dashboard/operations` — indicadores no âmbito autorizado
- `GET /api/dashboard/integrations` — dashboard de integrações
- `POST /api/devices` — provisionamento de dispositivo
- `GET /api/devices` — consulta de dispositivos
- `PATCH /api/devices/:deviceId` — alteração do nome do dispositivo
- `POST /api/devices/:deviceId/revoke` — revogação individual

## Workers

- `npm run worker:devices` — processa entregas Android, reconcilia outbox, recupera leases
- `npm run worker:cleanup` — processa limpeza de dados operacionais e tarefas Redis

## Configuração local

Requisitos: Node.js 20+ e npm 10+.

```bash
npm install
cp .env.example .env
npm start
```

Variáveis importantes: `NODE_ENV`, `PORT`, `AUTH_SECRET`, `APP_ORIGIN`, `DATABASE_URL`, `REDIS_URL`, `REDIS_PREFIX`, `REDIS_TLS`, `REDIS_USERNAME`, `REDIS_PASSWORD`, `REDIS_TASK_TTL_SECONDS`, `REDIS_TASK_LEASE_MS`, `REDIS_RETRY_BASE_MS`, `REDIS_TASK_RECOVERY_INTERVAL_MS`, `REDIS_LOCK_LEASE_MS`, `REDIS_LOCK_RENEW_MS`, `REDIS_CLEANUP_BATCH_SIZE`. `OPERATIONS_ENCRYPTION_KEY` só é necessária para ler registos operacionais históricos cifrados.

## Testes

```bash
npm test
```

Os testes usam `node:test`, HTTP local e repositories em memória. Cobrem autenticação, permissões, estados, isolamento, CSRF, origens não autorizadas, bootstrap administrativo, transições, auditoria e frontend.

Testes de integração PostgreSQL requerem `DATABASE_URL` configurada. Testes de integração Redis requerem `redis-server` e `redis-cli` instalados localmente.

```bash
npm run test:redis:integration
```

## Primeiro administrador

O registo público nunca cria administradores. O primeiro administrador é criado por comando controlado:

```bash
PAYNEXA_ADMIN_NAME="Nome Admin" \
PAYNEXA_ADMIN_EMAIL="admin@example.com" \
PAYNEXA_ADMIN_PASSWORD="uma-password-com-10-ou-mais-caracteres" \
npm run admin:bootstrap
```

## Migrações

As migrações PostgreSQL estão em `database/migrations/` e são aplicadas via `npm run db:migrate`.

## Próximas fases

Ficam reservados para fases posteriores: páginas de vendas, integrações comerciais, notificações e infraestrutura de deploy.