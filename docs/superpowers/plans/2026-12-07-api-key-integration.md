# API Key Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Permitir a receção autenticada de operações externas através de API keys próprias de contas ativas.

**Architecture:** Uma tabela `api_keys` será o owner persistente das credenciais. Middleware Bearer identifica a conta e injeta `request.user`; o serviço de operações existente continua responsável por validação, idempotência, fingerprint e encriptação. A gestão das credenciais usa sessão e CSRF.

**Tech Stack:** Node.js, Express, PostgreSQL, Node `crypto`, frontend vanilla existente e testes `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-07-api-key-integration-design.md`

## Global Constraints

- Aceitar exclusivamente `N`, `S`, `O1` e `O2` no corpo da operação.
- Guardar apenas hash da API key; mostrar o segredo uma única vez.
- Contas `PENDING` e `SUSPENDED` não geram nem utilizam API keys.
- Não remover sessão, CSRF, AES-256-GCM, fingerprint HMAC ou isolamento existente.
- Não executar migrations, commit, push ou deploy.

## Review Focus

- Hash/ciphertext nunca deve aparecer em resposta ou log: testes de criação e autenticação verificam o envelope público.
- API key revogada deve falhar mesmo quando a conta continua ativa: teste de revogação.
- Corpo com `merchant_id`, campos antigos ou campos adicionais deve falhar: teste de contrato Bearer.
- A mesma idempotency key em contas distintas não deve colidir: teste de isolamento.
- Rate limit deve responder 429 sem revelar se a chave existe: teste de limite.

### Task 1: Persistência e serviço de API keys

**Files:**
- Create: `database/migrations/006_api_keys.sql`
- Create: `backend/src/security/apiKey.js`
- Modify: `backend/src/repositories/userRepository.js`
- Modify: `backend/src/app.js`
- Test: `backend/tests/api-key.test.js`

**Interfaces:**
- `apiKey.createForUser(userId) -> { apiKey, record }`
- `apiKey.authenticate(rawKey) -> user | null`
- repository methods `getApiKeyStatus`, `createApiKey`, `revokeApiKey`

- [ ] Escrever teste de geração: resposta contém segredo, repository recebe apenas hash/salt.
- [ ] Executar teste e observar falha.
- [ ] Criar migration com FK para `users`, hash/salt, prefixo, revocation timestamps e índice único parcial para uma chave ativa por conta.
- [ ] Implementar geração com `crypto.randomBytes`, hash com `scrypt` e comparação com `timingSafeEqual`; nunca incluir segredo em logs.
- [ ] Implementar métodos de repository e gestão de rotação/revogação.
- [ ] Executar testes focados e confirmar GREEN.

### Task 2: Middleware Bearer e rate limiting

**Files:**
- Create: `backend/src/middleware/apiKeyAuth.js`
- Create: `backend/src/middleware/apiRateLimit.js`
- Test: `backend/tests/api-key.test.js`

**Interfaces:**
- `apiKeyAuth(userRepository) -> middleware`
- `apiRateLimit(options) -> middleware`

- [ ] Escrever testes para Bearer válido/inválido, revogado, PENDING, SUSPENDED e limite 429.
- [ ] Executar testes e observar falha.
- [ ] Implementar extração estrita do header e identidade exclusivamente pelo hash persistido.
- [ ] Implementar limite por chave/IP com resposta neutra e sem segredo.
- [ ] Executar testes focados e confirmar GREEN.

### Task 3: Rotas de gestão e receção externa

**Files:**
- Create: `backend/src/routes/apiKeys.js`
- Modify: `backend/src/routes/transactions.js`
- Modify: `backend/src/app.js`
- Test: `backend/tests/api-key.test.js`

- [ ] Escrever testes HTTP para criação, estado, revogação, rotação e POST Bearer.
- [ ] Executar testes e observar falha.
- [ ] Adicionar endpoints de gestão protegidos por sessão/CSRF:
  - `GET /api/users/me/api-key`
  - `POST /api/users/me/api-key`
  - `DELETE /api/users/me/api-key`
- [ ] Colocar a autenticação Bearer apenas no POST de operações, preservando CSRF no fluxo web.
- [ ] Reutilizar `operationService.receive` sem aceitar identificador de conta do cliente.
- [ ] Executar testes focados e confirmar GREEN.

### Task 4: Interface de Definições

**Files:**
- Modify: `frontend/public/js/app.js`
- Modify: `frontend/public/css/styles.css`
- Test: `backend/tests/frontend-contract.test.js`

- [ ] Testar presença de Integração API e ausência de segredo em markup estático.
- [ ] Implementar geração, cópia, estado, revogação com confirmação e substituição.
- [ ] Manter segredo apenas em estado transitório até o utilizador o copiar/fechar.
- [ ] Executar testes focados e confirmar GREEN.

### Task 5: Verificação final

- [ ] Executar `REDIS_URL='' npm test` com uma chave local válida de encriptação.
- [ ] Executar `git diff --check` e `node --check` nos JavaScript alterados.
- [ ] Confirmar que a migration não foi executada e que o backup não foi modificado.
- [ ] Rever `git status` sem criar commit ou push.
