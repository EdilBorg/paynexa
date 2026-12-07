# Fluxo N/S/O1/O2 e entrega Android Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Entregar N/S, O1, O2 e o número da conta autenticada ao dispositivo Android pela fila existente, com validação, sequência, ownership, idempotência e dados operacionais legíveis.

**Architecture:** O serviço de integração continua a ser a autoridade da sequência e passa a publicar tarefas na fila Redis/in-memory existente. O serviço de tarefas mantém leases, retries e autenticação de dispositivos; callbacks atualizam o estado de entrega da operação. Novas mensagens são gravadas em JSONB, enquanto colunas cifradas históricas permanecem intactas.

**Tech Stack:** Node.js 20+, Express, PostgreSQL migrations, Redis/in-memory queue, `node:test`, frontend vanilla existente.

**Spec:** `docs/superpowers/specs/2026-12-08-nso1o2-device-flow-design.md`

## Global Constraints

- N, S, O1 e O2 aceitam no máximo 500 caracteres e o backend é a autoridade final.
- N/S é uma tarefa; O1, O2 e o número são tarefas separadas.
- O número vem de `user_settings` da conta autenticada pela API Key.
- Não criar uma segunda fila nem remover proteções de autenticação/transporte.
- Não destruir dados históricos nem editar migrations aplicadas.
- Não alterar o design visual existente.

## Review Focus

- Reenvio da mesma idempotency key não deve criar outra tarefa.
- O2 fora de ordem ou número sem O2 não deve criar tarefa.
- Uma conta não pode enfileirar/confirmar tarefa de outra conta ou dispositivo revogado.
- Falha de fila após a gravação deve produzir estado de recuperação, não sucesso falso.
- Registos históricos cifrados devem continuar legíveis sem serem apagados pela migration.

### Task 1: Contratos de payload e persistência legível

**Files:**
- Modify: `backend/src/domain/integrationOperationContracts.js`
- Modify: `backend/src/services/integrationOperationService.js`
- Modify: `backend/src/repositories/integrationOperationRepository.js`
- Modify: `backend/src/repositories/transactionRepository.js`
- Modify: `backend/src/security/operationalDataCrypto.js` apenas para compatibilidade histórica
- Create: `database/migrations/008_plain_operational_data_and_delivery.sql`
- Test: `backend/tests/integration-operation.test.js`, `backend/tests/integration-operation-service.test.js`, `backend/tests/operational-data.test.js`

- [ ] Escrever testes falhos para 500/501 caracteres, payloads exatos por etapa e nova gravação legível sem `OPERATIONS_ENCRYPTION_KEY`.
- [ ] Executar os testes e confirmar falha pelo limite/ausência do novo contrato.
- [ ] Adicionar JSONB e campos de entrega na migration incremental; manter colunas históricas.
- [ ] Implementar validação de strings não vazias com máximo 500 e persistência plain JSONB; preservar fingerprint apenas como mecanismo de idempotência não criptográfico dependente da configuração existente, ou substituí-lo por digest adequado sem bloquear processamento.
- [ ] Executar testes direcionados e confirmar aprovação.

### Task 2: Publicação idempotente das quatro tarefas

**Files:**
- Modify: `backend/src/services/integrationOperationService.js`
- Modify: `backend/src/app.js`
- Modify: `backend/src/services/deviceTaskService.js`
- Modify: `backend/src/repositories/integrationOperationRepository.js`
- Test: `backend/tests/integration-operation-service.test.js`, `backend/tests/device.test.js`

- [ ] Escrever testes falhos que afirmem N/S numa tarefa, O1 e O2 isolados, e número apenas após O2.
- [ ] Executar os testes e confirmar falha pela ausência de enqueue.
- [ ] Enfileirar com `operationId`, `deviceId`, tipo de etapa e instrução plain; obter o telefone via `getSettings(user.id)` somente após O2.
- [ ] Tornar replay idempotente sem tarefa duplicada e marcar falha de publicação sem devolver sucesso falso.
- [ ] Executar testes direcionados e confirmar aprovação.

### Task 3: Estados de entrega e isolamento Android

**Files:**
- Modify: `backend/src/services/deviceTaskService.js`
- Modify: `backend/src/routes/deviceTasks.js` apenas se necessário
- Modify: `backend/src/repositories/integrationOperationRepository.js`
- Modify: `backend/src/domain/deviceTaskContracts.js` apenas se necessário
- Test: `backend/tests/device.test.js`, `backend/tests/redis-device-task-queue.test.js`

- [ ] Escrever testes falhos para `received`, `completed`, `failed`, retry sem duplicação e dispositivo revogado.
- [ ] Executar os testes e confirmar falha no estado persistido/callback.
- [ ] Atualizar a operação pela associação `ownerId/deviceId/operationId`, mantendo lease e respostas atuais.
- [ ] Executar a suíte de fila e os testes direcionados.

### Task 4: Cliente M sem alteração visual

**Files:**
- Modify: `frontend/public/js/app.js` apenas no contrato funcional/documentação existente, se necessário
- Modify: `docs/api/integration-operations.md`
- Test: `backend/tests/frontend-contract.test.js`

- [ ] Adicionar ao contrato do cliente limites 500 e estados de entrega, sem expor API Key em JavaScript do dashboard.
- [ ] Executar o teste de contrato frontend e confirmar que não houve alterações em CSS, HTML estrutural, cores, layout ou navegação.

### Task 5: Verificação integral e entrega Git

- [ ] Executar testes direcionados, integração Redis relevante, `npm test` e `git diff --check`.
- [ ] Rever o diff completo e confirmar ausência do `.backup` e de alterações não relacionadas.
- [ ] Solicitar revisão final independente, corrigir issues críticos/importantes com TDD.
- [ ] Commitar e fazer push somente para `feature/paynexa-fase-2`, sem force push, apenas se todos os testes exigidos passarem.
