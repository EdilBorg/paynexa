# PAYNEXA — Relatório de Auditoria da Fase 2

**Data da revisão documental:** 2026-12-08  
**Branch:** `feature/paynexa-fase-2`  
**Commit de implementação auditado (última correção funcional):** `9fb5e4dc04134234e9950061a518042e0acfafe7`  
**HEAD documental anterior a esta revisão:** `463611dc58aa2101510e5f57e4e0786ec0e483b7`  
**Nota:** Este documento analisa a implementação presente na branch. O SHA deste próprio commit documental não é listado como evidência de testes; a lista de commits abaixo regista apenas commits anteriores a esta versão do relatório, salvo indicação em contrário após publicação.

---

## 1. Resumo Executivo

A auditoria da Fase 2 identificou que o ciclo de vida dos dados operacionais (N, S, O1, O2, número de telefone) não estava a ser gerido correctamente. Os dados persistiam permanentemente no PostgreSQL mesmo após as operações atingirem estados terminais (COMPLETED/FAILED), violando o requisito de eliminação automática.

**Principais correcções implementadas no código:**
- Eliminação automática de `operational_data`, `operational_data_encrypted`, `operational_data_fingerprint` quando a operação atinge COMPLETED ou FAILED
- Limpeza automática de payloads da tabela `integration_delivery_outbox` em estados terminais
- Limpeza automática de tarefas na fila Redis quando a operação termina
- Verificação, por análise de código, de que nenhum dado operacional sensível é exposto em logs, eventos de auditoria ou respostas HTTP
- Sequência obrigatória N/S → O1 → O2 → PHONE, renovação de lease e origem correcta do PHONE (body da etapa 3)

A integração real com Android/Automate e a comunicação real com WhatsApp **não foram demonstradas**. Os testes completos da versão final continuam **pendentes**.

---

## 2. Problemas Identificados

### 2.1 Persistência Indevida de Dados Operacionais (CRÍTICO)

**Localização:** `backend/src/repositories/integrationOperationRepository.js` — função `syncOperationFromDeliveries`

**Problema:** Quando uma operação atingia estado COMPLETED (todas as 4 entregas concluídas) ou FAILED (qualquer entrega falhou definitivamente), os dados operacionais (N, S, O1, O2, telefone) permaneciam armazenados nas colunas:
- `integration_operations.operational_data` (JSONB)
- `integration_operations.operational_data_encrypted` (BYTEA)
- `integration_operations.operational_data_fingerprint` (BYTEA)

**Causa:** A função `syncOperationFromDeliveries` actualizava o status da operação mas não implementava a limpeza dos dados operacionais.

**Impacto:** Violação do princípio de minimização de dados; exposição desnecessária em caso de vazamento; não conformidade com requisitos de eliminação automática.

### 2.2 Payloads da Outbox Não Limpos (ALTO)

**Localização:** `backend/src/repositories/integrationOperationRepository.js` — tabela `integration_delivery_outbox`

**Problema:** Payloads na tabela `integration_delivery_outbox` (coluna `payload` JSONB) não eram limpos quando a operação terminava.

**Causa:** Ausência de lógica de limpeza na transição para estados terminais.

**Impacto:** Dados operacionais sensíveis permaneciam na outbox mesmo após conclusão/falha.

### 2.3 Tarefas Órfãs na Fila Redis (ALTO)

**Localização:** `backend/src/services/redisDeviceTaskQueue.js` e `backend/src/services/inMemoryDeviceTaskQueue.js`

**Problema:** Quando uma operação atingia estado terminal, tarefas relacionadas permaneciam na fila Redis com os seus payloads (instruções contendo N, S, O1, O2, telefone).

**Causa:** Não existia mecanismo para limpar tarefas da fila por `operationId`.

**Impacto:** Vazamento de memória no Redis; tarefas órfãs poderiam ser processadas incorrectamente; dados sensíveis expostos no Redis.

### 2.4 Eliminação Manual Apenas via Endpoint DELETE (MÉDIO)

**Localização:** `backend/src/services/integrationOperationService.js` — função `deleteData`

**Problema:** A eliminação de dados operacionais só ocorria via chamada manual ao endpoint `DELETE /api/integrations/operations/:operationId/data`.

**Causa:** Ausência de trigger automático na transição de estado.

**Impacto:** Dependência de acção manual; risco de esquecimento; não atende ao requisito de eliminação automática.

---

## 3. Causas Raiz

1. **Arquitectura de sincronização incompleta:** A função `syncOperationFromDeliveries` era responsável por sincronizar o estado da operação com base nas entregas, mas não incluía acções de ciclo de vida (cleanup) nas transições terminais.

2. **Separação de responsabilidades inadequada:** A limpeza de PostgreSQL (repository), Redis (queue) e coordenação (service) não estava integrada no fluxo de transição de estado.

3. **Falta de gancho de ciclo de vida:** Não existia um padrão de callback ou evento disparado quando a operação atingia estado terminal para coordenar limpeza entre camadas.

---

## 4. Correcções Implementadas

### 4.1 Eliminação Automática no PostgreSQL (Repository)

**Ficheiro:** `backend/src/repositories/integrationOperationRepository.js`

**Alterações na função `syncOperationFromDeliveries`:**
```javascript
// Detecta transição para estado terminal
let reachedTerminal = false;
if (allCompleted && operation.status === STAGE_STATES.WAITING_DELIVERY) {
  nextStatus = STAGE_STATES.COMPLETED;
  reachedTerminal = true;
} else if (anyFailed && !['COMPLETED', 'FAILED'].includes(operation.status)) {
  nextStatus = STAGE_STATES.FAILED;
  reachedTerminal = true;
}

// Executa limpeza dentro da mesma transação
if (reachedTerminal) {
  await client.query(`
    UPDATE integration_operations
    SET operational_data = NULL,
        operational_data_encrypted = NULL,
        operational_data_fingerprint = NULL,
        operational_data_deleted_at = now()
    WHERE id = $1 AND owner_id = $2
      AND (operational_data IS NOT NULL OR operational_data_encrypted IS NOT NULL)
  `, [operation.id, operation.owner_id]);
  
  await client.query(`
    UPDATE integration_delivery_outbox
    SET payload = NULL,
        status = CASE WHEN status = 'PENDING' THEN 'CANCELLED' ELSE status END
    WHERE operation_id = $1 AND owner_id = $2
  `, [operation.id, operation.owner_id]);
}
```

**Retorno alterado:** De `updatedOperation` para `{ operation: updatedOperation, reachedTerminal }` para permitir coordenação com camadas superiores.

**Callers actualizados:**
- `createStage1` → retorna `{ created, reachedTerminal }`
- `advanceStage` → retorna `{ created, reachedTerminal }`
- `markOutboxDispatched` → retorna `{ operation, deliveries, reachedTerminal }`
- `recordDeliveryTransition` → retorna `{ operation, delivery, deliveries, ignored, reachedTerminal }`

### 4.2 Limpeza da Fila Redis (Queue Adapters)

**Ficheiro:** `backend/src/services/redisDeviceTaskQueue.js`

**Novo método `deleteTasksForOperation(operationId, ownerId)`:**
- Escaneia chaves `paynexa:device-task:*`
- Identifica tarefas pertencentes à operação/owner
- Remove hash da tarefa e entradas em sorted sets (available, lease)

**Ficheiro:** `backend/src/services/inMemoryDeviceTaskQueue.js`

**Novo método `deleteTasksForOperation(operationId, ownerId)`:**
- Itera mapa interno `tasks`
- Remove entradas onde `task.operationId === operationId && task.ownerId === ownerId`

### 4.3 Coordenação no Device Task Service

**Ficheiro:** `backend/src/services/deviceTaskService.js`

**Alterações:**
1. Função `mark()` retorna o resultado de `recordDeliveryTransition` (inclui `reachedTerminal`)
2. `completed()` e `failed()` verificam `markResult?.reachedTerminal` e chamam `queue.deleteTasksForOperation()`
3. Novo método público `cleanupOperationQueue(operationId, ownerId)` para uso pelo integrationOperationService

### 4.4 Coordenação no Integration Operation Service

**Ficheiro:** `backend/src/services/integrationOperationService.js`

**Alteração na função `deleteData()`:**
```javascript
const deleted = await integrationOperationRepository.deleteDataForOwner(operationId, user.id);
if (deviceTaskService && typeof deviceTaskService.cleanupOperationQueue === 'function') {
  await deviceTaskService.cleanupOperationQueue(operationId, user.id);
}
```

### 4.5 Verificação de Segurança de Dados

**Auditado por análise de código (execução funcional completa pendente):**
- Nenhum `console.log/error/warn` identificado a expor N, S, O1, O2, telefone
- Eventos de auditoria (`audit_logs`, `integration_operation_events`) não contêm dados operacionais no código inspeccionado
- Respostas HTTP públicas (`publicResponse`) não incluem `operational_data`
- Mensagens de erro não expõem valores sensíveis no código inspeccionado
- Endpoint `/operational-data` protegido por autenticação e autorização de ownership

### 4.6 Sequência, Lease e Origem do PHONE

- Sequência obrigatória N/S → O1 → O2 → PHONE reforçada no repositório, outbox e dispatcher
- Endpoint de renovação de lease: `POST /api/device/tasks/:taskId/renew`
- PHONE recebido no body da etapa 3 (junto com O2), não a partir de `user_settings`

Estas alterações estão documentadas em `docs/api/android-automate-protocol.md`. O protocolo deixa explícito que **não existe neste repositório um fluxo real do Automate nem automação real do WhatsApp testada em dispositivo**.

---

## 5. Ficheiros Modificados (Implementação)

| Ficheiro | Tipo de Alteração |
|---------|-------------------|
| `backend/src/repositories/integrationOperationRepository.js` | Core: eliminação automática PG, retorno `reachedTerminal` |
| `backend/src/services/redisDeviceTaskQueue.js` | Novo método `deleteTasksForOperation` |
| `backend/src/services/inMemoryDeviceTaskQueue.js` | Novo método `deleteTasksForOperation` |
| `backend/src/services/deviceTaskService.js` | Coordenação limpeza Redis, novo `cleanupOperationQueue` |
| `backend/src/services/integrationOperationService.js` | Limpeza Redis no `deleteData` manual; origem PHONE |
| `backend/src/workers/cleanupWorker.js` | Reclamações atómicas com lease, ciclo de vida e exportações |
| `backend/src/workers/outboxDispatcher.js` / rotas device | Despacho sequencial e renovação de lease |
| `docs/api/android-automate-protocol.md` | Contrato HTTP e limitações da integração real |

---

## 6. Migrações de Banco de Dados

**Nenhuma migração nova foi introduzida pelas correcções de limpeza automática.** As correcções utilizam colunas e tabelas existentes:
- `integration_operations.operational_data_deleted_at`
- `integration_delivery_outbox.payload`
- Tabelas de entregas, outbox e `integration_operation_cleanup`

Migrações anteriores da Fase 2 (incluindo remoção de dependência de `emola_number`) fazem parte do histórico da branch, mas não são objecto desta revisão documental.

---

## 7. Testes

### 7.1 Resultados Históricos (Commit `efc43e3`)

*Estes resultados pertencem a uma execução anterior e **não validam** a versão actual da branch.*

```
91 testes passaram
13 testes ignorados (requerem Redis/PostgreSQL real)
4 falhas (3 esperadas — API e-Mola removida; 1 integração PostgreSQL com problema de lease no ambiente de teste)
```

Não transformar estes números em aprovação dos commits posteriores (`9fb5e4d`, commits documentais, ou HEAD actual).

### 7.2 Estado dos Testes na Versão Actual

**Testes da versão actual: PENDENTES.**

Nesta actualização documental **não** foram reexecutados testes unitários, de integração nem de concorrência. A validação integral (PostgreSQL real, Redis real, concorrência, leases, recuperação, fluxo completo e ponta a ponta) está reservada para a fase final.

### 7.3 Cenários — Evidência e Estado

| Cenário | Tipo de evidência | Commit de referência | Estado |
|---------|-------------------|----------------------|--------|
| Recepção correcta de N/S | Teste unitário / fluxo device | `efc43e3` (histórico) | VALIDADO HISTORICAMENTE — NÃO REEXECUTADO NESTA VERSÃO |
| Bloqueio de O1 antes de N/S | Teste unitário / fluxo device | `efc43e3` (histórico) | VALIDADO HISTORICAMENTE — NÃO REEXECUTADO NESTA VERSÃO |
| Bloqueio de O2 antes de O1 | Teste unitário / fluxo device | `efc43e3` (histórico) | VALIDADO HISTORICAMENTE — NÃO REEXECUTADO NESTA VERSÃO |
| Bloqueio de PHONE antes de O2 | Teste unitário / fluxo device | `efc43e3` (histórico) | VALIDADO HISTORICAMENTE — NÃO REEXECUTADO NESTA VERSÃO |
| Conclusão correcta de todas as etapas | Teste unitário / fluxo device | `efc43e3` (histórico) | VALIDADO HISTORICAMENTE — NÃO REEXECUTADO NESTA VERSÃO |
| Falha temporária e retry | Teste unitário / fluxo device | `efc43e3` (histórico) | VALIDADO HISTORICAMENTE — NÃO REEXECUTADO NESTA VERSÃO |
| Falha definitiva | Teste unitário / fluxo device | `efc43e3` (histórico) | VALIDADO HISTORICAMENTE — NÃO REEXECUTADO NESTA VERSÃO |
| Recuperação após expiração de lease | Teste unitário / fluxo device | `efc43e3` (histórico) | VALIDADO HISTORICAMENTE — NÃO REEXECUTADO NESTA VERSÃO |
| Idempotência | Teste unitário / fluxo device | `efc43e3` (histórico) | VALIDADO HISTORICAMENTE — NÃO REEXECUTADO NESTA VERSÃO |
| Rejeição de duplicados com dados diferentes | Teste unitário | `efc43e3` (histórico) | VALIDADO HISTORICAMENTE — NÃO REEXECUTADO NESTA VERSÃO |
| Isolamento entre comerciantes | Teste unitário / fluxo device | `efc43e3` (histórico) | VALIDADO HISTORICAMENTE — NÃO REEXECUTADO NESTA VERSÃO |
| Rejeição de dispositivos revogados | Teste unitário / fluxo device | `efc43e3` (histórico) | VALIDADO HISTORICAMENTE — NÃO REEXECUTADO NESTA VERSÃO |
| Eliminação automática após sucesso | Análise de código + histórico | `efc43e3` / código actual | ANALISADO NO CÓDIGO — EXECUÇÃO FUNCIONAL PENDENTE |
| Eliminação automática após falha definitiva | Análise de código + histórico | `efc43e3` / código actual | ANALISADO NO CÓDIGO — EXECUÇÃO FUNCIONAL PENDENTE |
| Preservação durante retries legítimos | Análise de código + histórico | `efc43e3` / código actual | ANALISADO NO CÓDIGO — EXECUÇÃO FUNCIONAL PENDENTE |
| Eliminação de payloads da outbox | Análise de código | Código actual | ANALISADO NO CÓDIGO — EXECUÇÃO FUNCIONAL PENDENTE |
| Impossibilidade de recuperar dados eliminados | Análise de código | Código actual | ANALISADO NO CÓDIGO — EXECUÇÃO FUNCIONAL PENDENTE |
| Consistência PostgreSQL ↔ Redis | Integração histórica | `efc43e3` (histórico) | VALIDADO HISTORICAMENTE — NÃO REEXECUTADO NESTA VERSÃO |
| Ausência de dados operacionais em logs/eventos | Análise manual de código | Código actual | ANALISADO NO CÓDIGO — EXECUÇÃO FUNCIONAL PENDENTE |
| Recuperação de falhas sem duplicar | Teste unitário / fluxo device | `efc43e3` (histórico) | VALIDADO HISTORICAMENTE — NÃO REEXECUTADO NESTA VERSÃO |
| Renovação de lease (`/renew`) | Análise de código + docs | `9fb5e4d` | ANALISADO NO CÓDIGO — EXECUÇÃO FUNCIONAL PENDENTE |
| Origem do PHONE no body da etapa 3 | Análise de código + docs | `9fb5e4d` | ANALISADO NO CÓDIGO — EXECUÇÃO FUNCIONAL PENDENTE |

### 7.4 Integração PostgreSQL + Redis

#### A. Resultados históricos

- Ficheiro de referência: `phase2-postgres-redis.integration.test.js`
- Cenários reportados em execuções anteriores: fluxo N/S → O1 → O2 → PHONE, outbox, backoff, isolamento entre contas, recuperação de lease
- Commit de referência dos resultados históricos: `efc43e3`
- Limitações conhecidas na altura: parte dos testes de infraestrutura era ignorada sem Redis/PostgreSQL reais; existiu pelo menos uma falha de integração PostgreSQL ligada a lease no ambiente de teste

#### B. Estado da versão actual

- **Não reexecutado** nesta actualização documental
- Validação integral com PostgreSQL real e Redis real **pendente** para a fase final

#### C. Testes pendentes (fase final)

- Integração PostgreSQL real
- Integração Redis real
- Isolamento entre contas
- Recuperação de leases
- Concorrência
- Outbox e reentrega
- Fluxo completo N/S → O1 → O2 → PHONE com worker
- Expiração e renovação de leases sob carga

### 7.5 Testes Não Executados por Dependência de Infraestrutura

| Teste | Razão |
|-------|-------|
| Redis real — claims concorrentes | Requer instância Redis real |
| Redis real — isolamento de dispositivos | Requer instância Redis real |
| Redis real — persistência AOF | Requer instância Redis real |
| Redis real — recuperação de lease | Requer instância Redis real |
| Redis real — retry / backoff / maxAttempts | Requer instância Redis real |
| Redis real — expiração / limpeza | Requer instância Redis real |
| PostgreSQL + Redis real + worker (fluxo completo) | Requer ambas as infraestruturas |

Estes testes são tipicamente ignorados quando `REDIS_URL` (ou equivalente) não está configurado. A lógica correspondente foi analisada via adapters em memória e código de repositório; **não constitui aprovação da versão actual**.

---

## 8. Resultados por Requisito

| Requisito | Classificação | Observação |
|-----------|---------------|------------|
| Sequência obrigatória N/S → O1 → O2 → PHONE | ANALISADO NO CÓDIGO | Validação histórica em testes; reexecução pendente |
| Comunicação segura backend–Android (contrato HTTP) | ANALISADO NO CÓDIGO | Device auth, leases e idempotência no backend; integração Automate real pendente |
| Isolamento comerciante / dispositivo | ANALISADO NO CÓDIGO | Evidência histórica; reexecução pendente |
| Persistência correcta de estados | ANALISADO NO CÓDIGO | Máquina de estados no código; reexecução pendente |
| Gestão de filas temporárias | ANALISADO NO CÓDIGO | Redis + in-memory; cleanup implementado |
| Eliminação automática de dados em estados terminais | CORRIGIDO NO CÓDIGO | Implementado em `syncOperationFromDeliveries`; execução funcional completa pendente |
| Recuperação de tarefas em falhas | ANALISADO NO CÓDIGO | Worker e outbox; reexecução pendente |
| Idempotência e prevenção de duplicação | ANALISADO NO CÓDIGO | Evidência histórica; reexecução pendente |
| Histórico de auditoria sem dados sensíveis | ANALISADO NO CÓDIGO | Auditoria manual de código |
| Dashboards preservados | ANALISADO NO CÓDIGO | `listForScope` / `summaryForScope` não usam `operational_data` |
| Integração real Android / Automate | PENDENTE | Explicitamente fora do âmbito demonstrado nesta fase |
| Comunicação real WhatsApp | PENDENTE | Explicitamente fora do âmbito demonstrado nesta fase |

---

## 9. Riscos Remanescentes

| Risco | Probabilidade | Impacto | Mitigação |
|-------|---------------|---------|-----------|
| Race condition entre `completed()` e `deleteTasksForOperation` | Baixa | Médio | Operação idempotente; `deleteTasksForOperation` tolera tarefas inexistentes |
| Falha parcial: commit PG OK, limpeza Redis falha | Muito baixa | Baixo | Dados já NULL no PG; tarefas Redis expiram por TTL |
| Worker parado por longo período | Média | Baixo | TTL das tarefas Redis (padrão 24h) favorece limpeza eventual |
| Concorrência em `deleteTasksForOperation` (scan Redis) | Baixa | Baixo | Scan em batches; operações atómicas por chave |
| Integração Android/WhatsApp não demonstrada | Certa (estado actual) | Alto para produção | Reservado à fase final; não aprovar produção sem essa evidência |

---

## 10. Checklist de Validação

### A. Implementado e documentado

- [x] Eliminação automática de dados operacionais em COMPLETED/FAILED
- [x] Limpeza coordenada PostgreSQL (dados + outbox) e Redis (fila de tarefas)
- [x] Preservação durante retries legítimos (estado RETRYING não dispara limpeza)
- [x] Protecções de exposição de dados operacionais no código (logs, auditoria, respostas públicas)
- [x] Compatibilidade com schema existente para a limpeza automática
- [x] Reclamação atómica de intenções de cleanup com lease (`FOR UPDATE SKIP LOCKED` + lease de 5 min)
- [x] Ciclo de vida do worker de cleanup (recursos partilhados, encerramento seguro)
- [x] Readiness check que valida a tabela `integration_operation_cleanup`
- [x] Exportações públicas do módulo `cleanupWorker` restauradas
- [x] Encerramento seguro de Redis e PostgreSQL de forma independente
- [x] Renovação de lease (`POST /api/device/tasks/:taskId/renew`)
- [x] Origem do PHONE no body da etapa 3 (junto com O2)
- [x] Documentação do protocolo Android/Automate alinhada com o contrato HTTP do backend

### B. Verificações efectivamente realizadas

- [x] Análise manual de código: ausência de exposição óbvia de dados operacionais em logs/console
- [x] Análise manual de código: eventos de auditoria sem payloads operacionais sensíveis
- [x] Análise manual de código: respostas HTTP públicas sem `operational_data`
- [x] Análise de código da eliminação automática em `syncOperationFromDeliveries`
- [x] Análise de código da limpeza da outbox em estado terminal
- [x] Análise de código da limpeza Redis (adapters)
- [x] Confirmação documental de que o protocolo Android declara integração real pendente

**Nota:** Existência de ficheiros de teste **não** equivale a execução bem-sucedida na versão actual.

### C. Validações pendentes (fase final)

- [ ] Testes funcionais completos
- [ ] Testes de integração com PostgreSQL real
- [ ] Testes de integração com Redis real
- [ ] Testes de concorrência
- [ ] Testes de expiração e renovação de leases
- [ ] Testes de recuperação e reentrega
- [ ] Fluxo completo N/S → O1 → O2 → PHONE
- [ ] Integração real com Android/Automate
- [ ] Comunicação real com WhatsApp
- [ ] Testes de ponta a ponta

---

## 11. Divergência Identificada: Retenção Temporária de PHONE no PostgreSQL

Durante a implementação, identificou-se uma divergência entre a interpretação restrita (“PHONE apenas no Redis”) e a implementação actual:

**Evidência no código:**
- `integrationOperationService.js` inclui PHONE em `operational_data`
- `integrationOperationRepository.js` persiste `operational_data` (incluindo PHONE) no PostgreSQL
- O despacho da outbox lê PHONE de `operational_data` para criar a instrução da tarefa PHONE
- A limpeza automática em `syncOperationFromDeliveries` apaga `operational_data` (incluindo PHONE) ao atingir estado terminal

**Análise:**
O PHONE é necessário durante o ciclo activo para:
1. Criar a tarefa `OPERATION_ACCOUNT_PHONE` no outbox (etapa 3)
2. Popular a instrução quando a outbox é despachada
3. Permitir recuperação se o Redis falhar antes do despacho

A limpeza ocorre automaticamente e de forma transaccional quando a operação atinge COMPLETED ou FAILED.

**Decisão arquitectural registada:** manter persistência temporária no PostgreSQL durante o ciclo de vida activo, com eliminação automática no estado terminal, para recuperar outbox de forma durável e manter consistência transaccional.

**Risco residual:** baixo quanto a retenção permanente, desde que a limpeza terminal continue a ser validada por testes de integração na fase final.

---

## 12. Correcções de Worker e Lease (Commits de Implementação Posteriores)

Resumo das correcções de implementação posteriores à primeira limpeza automática (detalhe nos commits `103dc14`, `bbd10f4`, `cb88cf5` / `9fb5e4d` e afins):

### 12.1 `closeResources()` único e seguro

Uma única função encerra Redis e PostgreSQL de forma independente, preserva erros e evita encerrar recursos inexistentes ou duas vezes.

### 12.2 Ciclo de vida no arranque

`createResources()` cria o pool PostgreSQL primeiro; se a criação da fila falhar, o pool é encerrado e a excepção original é preservada.

### 12.3 Reclamação atómica de intenções de cleanup com lease

CTE com `FOR UPDATE SKIP LOCKED`, lease de 5 minutos (`next_attempt_at`), recuperação de intenções abandonadas e exclusividade entre instâncias do worker.

### 12.4 Encerramento e sinais

Flag `shuttingDown`, handlers SIGINT/SIGTERM unificados, `worker.stop()` a delegar para `closeResources()`.

### 12.5 Exportações públicas do `cleanupWorker`

Restauradas: `startCleanupWorker`, `createResources`, `verifyAndPrepare`, `closeResources`.

### 12.6 Renovação de lease e origem do PHONE

- Endpoint `POST /api/device/tasks/:taskId/renew` com validação de lease activo e estados permitidos
- PHONE no body da etapa 3, documentado no protocolo Android

---

## 13. Histórico de Commits Relevantes (Branch `feature/paynexa-fase-2`)

Lista em ordem cronológica aproximada (SHA curto → mensagem real). Inclui commits de implementação e commits documentais **anteriores** a esta versão do relatório.

| SHA curto | Mensagem |
|-----------|----------|
| `6af890c` | feat: add N/S/O1/O2 staged flow with plain delivery and Android task routing |
| `42f911d` | fix: sequential flow N/S/O1/O2/PHONE with outbox backoff and O2→PHONE dependency |
| `b1e0b06` | fix: enforce sequential Android task completion N/S → O1 → O2 → PHONE |
| `f057dc3` | fix: require completed Android predecessor before stage submission |
| `9553693` | fix: finalize phase 2 operational data lifecycle and android delivery |
| `75432d7` | docs: update phase 2 audit report with final results |
| `efc43e3` | fix: complete phase 2 corrections - operational data lifecycle, cleanup, validation, sequence enforcement |
| `fd62fb5` | fix: complete phase 2 frontend cleanup and worker fixes |
| `103dc14` | fix: correct readiness check and cleanup worker lifecycle |
| `bbd10f4` | fix: harden cleanup worker lifecycle and atomic claims |
| `cb88cf5` | fix: enforce cleanup claims with lease and safe shutdown |
| `a8c3182` | fix: outbox payload initialization for task dispatch |
| `9fb5e4d` | fix: implement lease renewal and PHONE origin fix |
| `8fa894f` | docs: finalize phase 2 android communication protocol |
| `5140fee` | docs: correct phase 2 protocol and audit report |
| `463611d` | docs: finalize phase 2 audit report accuracy |

O commit que publica **esta** revisão do relatório será criado após a escrita do ficheiro; se necessário, o histórico pode ser actualizado numa passagem posterior sem criar referência circular ao SHA ainda inexistente.

---

## 14. Conclusão

As correcções técnicas da Fase 2 foram implementadas no código da branch `feature/paynexa-fase-2`:

- Eliminação automática e transaccional dos dados operacionais em estados terminais
- Limpeza coordenada entre PostgreSQL e Redis
- Sequência prevista **N/S → O1 → O2 → PHONE**
- Mecanismos de fila, outbox, leases, renovação de lease e worker de cleanup
- Protocolo HTTP de comunicação com o dispositivo documentado em `docs/api/android-automate-protocol.md`

O backend disponibiliza o protocolo de comunicação e os mecanismos de gestão de tarefas. **A integração real com Android/Automate ainda não foi demonstrada.** **A comunicação real com WhatsApp ainda não foi demonstrada.**

Os testes completos da versão final (funcionais, integração PostgreSQL/Redis reais, concorrência, recuperação, renovação de leases, fluxo completo e ponta a ponta) **continuam pendentes**. Resultados históricos do commit `efc43e3` (91 passaram, 13 ignorados, 4 falharam) **não** aprovam a versão actual.

A aprovação desta fase **não** equivale a aprovação de produção. A decisão de produção depende de revisão CTO independente após a execução e evidência dos testes completos e da integração real Android/WhatsApp.
