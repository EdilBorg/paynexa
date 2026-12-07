# Paynexa

Fundação da plataforma de gestão e processamento de operações. A Fase 1 cobre identidade, autorização, isolamento de dados, validação, auditoria e os fluxos básicos de acesso da conta.

## Arquitetura atual

```text
frontend/public (HTML, CSS, JavaScript vanilla)
        ↓ fetch / cookies HttpOnly / X-CSRF-Token
Express → routes → middleware → controllers → repositories → PostgreSQL (fase posterior)
                                  ├── security
                                  ├── domain/transactionStates
                                  └── auditRepository
```

Os repositories continuam injetáveis nos testes, que usam memória. A integração PostgreSQL está preparada em `backend/src/db`, mas não é executada nem validada nesta fase.

## Funcionalidades da Fase 1

- Registo público sempre cria uma conta operacional em estado `PENDING` (`MERCHANT` é o identificador interno histórico).
- Login, sessão HMAC em cookie `HttpOnly`, logout e consulta de sessão.
- CSRF para mutações autenticadas através de `X-CSRF-Token`, associado à sessão.
- Verificação de `Origin`/`Referer` para mutações da API.
- Roles `ADMIN` e `MERCHANT`, com estados `PENDING`, `ACTIVE` e `SUSPENDED`.
- Isolamento de operações por `merchant_id` (identificador interno histórico).
- Metadata limitada; os dados operacionais `N`, `S`, `O1` e `O2` seguem validação própria (até 500 caracteres por campo) e novas gravações são armazenadas em JSONB legível. Colunas cifradas antigas permanecem para compatibilidade histórica.
- Transições de operações centralizadas e aplicadas no backend.
- Auditoria de registo, bootstrap administrativo, criação e alterações de operações.
- Contratos de operações, idempotência por `Idempotency-Key` e consultas isoladas para operações, histórico, tentativas e resumos.
- Dashboards administrativo e operacional com agregações, evolução por período e atividade recente.
- Histórico paginado com pesquisa, filtros, ordenação e detalhes seguros de eventos e tentativas.
- Infraestrutura inicial de dispositivos com credencial individual, revogação, isolamento por conta e contratos de tarefas.
- Adapter Redis para tarefas temporárias, com TTL, lease renovável, recuperação, limpeza de índices e retries; a persistência Redis real ainda depende de ambiente autorizado.
- Frontend vanilla responsivo para registo, login, sessão, logout, estados de conta, dashboards e histórico.

## Primeiro administrador

O registo público nunca cria administradores. O primeiro administrador é criado por comando controlado, com credenciais fornecidas no ambiente e não no código nem nos argumentos do processo:

```bash
PAYNEXA_ADMIN_NAME="Nome Admin" \
PAYNEXA_ADMIN_EMAIL="admin@example.com" \
PAYNEXA_ADMIN_PASSWORD="uma-password-com-10-ou-mais-caracteres" \
npm run admin:bootstrap
```

O comando falha quando já existe qualquer `ADMIN` e regista `BOOTSTRAP_ADMIN` na auditoria. O comando não deve ser executado sem PostgreSQL configurado; a integração da base será validada numa fase posterior.

## Rotas principais

- `GET /health` — verificação técnica.
- `POST /api/auth/register` — registo de conta.
- `POST /api/auth/login` — autenticação.
- `POST /api/auth/logout` — logout protegido por CSRF.
- `GET /api/auth/me` — sessão atual.
- `GET /api/auth/csrf` — token CSRF da sessão autenticada.
- `GET /api/users` — utilizadores para administrador ativo.
- `PATCH /api/users/:id/status` — alteração administrativa de estado.
- `GET/POST /api/transactions` — consulta e criação de operações.
- `GET /api/dashboard/admin` — indicadores globais para administrador ativo.
- `GET /api/dashboard/operations` — indicadores no âmbito autorizado da sessão.
- `GET /api/transactions/history` — histórico paginado e filtrável.
- `GET /api/transactions/:id` — detalhe seguro, eventos e tentativas da operação.
- `GET /api/transactions/:id/operational-data` — consulta dos dados operacionais apenas pelo proprietário.
- `DELETE /api/transactions/:id/operational-data` — eliminação definitiva dos dados operacionais pelo proprietário, protegida por CSRF.
- `PATCH /api/transactions/:id` — transição autorizada de operação.
- `POST /api/devices` — provisionamento de dispositivo com segredo de utilização única.
- `GET /api/devices` e `GET /api/devices/:deviceId` — consulta de dispositivos no âmbito autorizado.
- `PATCH /api/devices/:deviceId` — alteração do nome do dispositivo.
- `POST /api/devices/:deviceId/revoke` — revogação individual.
- `GET /api/device/tasks/next` — polling autenticado do dispositivo.
- `POST /api/device/tasks/:taskId/received` — confirmação de receção.
- `POST /api/device/tasks/:taskId/completed` — confirmação de conclusão.
- `POST /api/device/tasks/:taskId/failed` — comunicação de falha e retry controlado.

## Configuração local

Requisitos: Node.js 20+ e npm 10+.

```bash
npm install
cp .env.example .env
npm start
```

Variáveis importantes: `NODE_ENV`, `PORT`, `AUTH_SECRET`, `APP_ORIGIN`, `DATABASE_URL`, `REDIS_URL`, `REDIS_PREFIX`, `REDIS_TLS`, `REDIS_USERNAME`, `REDIS_PASSWORD`, `REDIS_TASK_TTL_SECONDS`, `REDIS_TASK_LEASE_MS`, `REDIS_RETRY_BASE_MS`, `REDIS_TASK_RECOVERY_INTERVAL_MS`, `REDIS_LOCK_LEASE_MS`, `REDIS_LOCK_RENEW_MS` e `REDIS_CLEANUP_BATCH_SIZE`. `OPERATIONS_ENCRYPTION_KEY` só é necessária para ler registos operacionais históricos cifrados; novas mensagens não dependem dela. O `.env` é ignorado pelo Git; use `.env.example` apenas como referência.

## Testes

```bash
npm test
```

Os testes usam `node:test`, HTTP local e repositories em memória. Cobrem autenticação, permissões, estados de conta, isolamento entre contas, CSRF, origens não autorizadas, metadata recursiva, bootstrap administrativo, transições, auditoria e presença do frontend.

PostgreSQL, migrações e Redis real não são executados nem validados nesta fase. MacroDroid e deploy continuam fora do escopo.

### Testes de integração Redis

Os testes de integração reais requerem `redis-server` e `redis-cli` instalados localmente. O comando seguinte inicia uma instância temporária apenas em `127.0.0.1`, numa porta livre, com AOF e um diretório temporário exclusivo:

```bash
npm run test:redis:integration
```

A suíte utiliza um prefixo aleatório por execução e subprefixos por teste. Não executa `FLUSHDB`, não usa a instância Redis do sistema e remove as chaves do próprio namespace e os recursos temporários no final. A execução é serial porque um dos cenários reinicia a instância Redis para validar a recuperação AOF.

Os testes reais cobrem concorrência de claims, isolamento, persistência entre adapters, recuperação AOF, leases, locks, retries, TTL, falhas de conexão e reinício do worker. PostgreSQL continua fora destes testes.

A migração declarativa `002_phase2_operation_foundation.sql` contém a base futura para chaves idempotentes, tentativas e eventos operacionais. Ela não foi executada nesta etapa.

A migração declarativa `003_devices.sql` define o armazenamento do hash das credenciais dos dispositivos. Também não foi executada. O adapter em memória continua disponível para desenvolvimento e testes; o adapter Redis requer Redis configurado e não foi validado contra um Redis real nesta etapa. Redis é a única fonte de verdade da fila; BullMQ não é utilizado.

Em ambiente de produção, o processo HTTP seleciona Redis apenas quando `REDIS_URL` está configurada. O processo de recuperação separado pode ser iniciado com `npm run worker:devices`. O worker recupera leases expirados; não executa operações financeiras nem integra o Automate.

## Próximas fases

Ficam reservados para fases posteriores: validação de PostgreSQL e migrações, integração de produção com Automate, páginas de vendas, integrações comerciais, notificações e infraestrutura de deploy.
