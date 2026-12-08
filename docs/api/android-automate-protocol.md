# Protocolo de Comunicação Android / Automate

> **Estado desta integração:** O contrato HTTP do servidor (`GET /api/device/tasks/next`, `POST /api/device/tasks/:taskId/received`, `POST /api/device/tasks/:taskId/completed`, `POST /api/device/tasks/:taskId/failed`, `POST /api/device/tasks/:taskId/renew`) está implementado e testado na camada backend/fila. **Não existe neste repositório um fluxo real do Automate nem automação real do WhatsApp testada em dispositivo físico/emulador** — essa parte permanece como trabalho pendente para a etapa de integração Android.

---

## 1. Autenticação do Dispositivo

1. O administrador ou conta proprietária provisiona o dispositivo em `POST /api/devices` (sessão autenticada + CSRF) e obtém `provisioningSecret` uma única vez.
2. O Automate deve guardar o segredo localmente de forma segura e enviá-lo em **todas** as requisições para `/api/device/tasks/*` no cabeçalho `Authorization`:

```http
Authorization: Device <provisioningSecret>
Content-Type: application/json
```

- Nunca usar `Bearer` (reservado à API Key externa) nem enviar `ownerId` ou `deviceId` para tentar escolher outra conta/dispositivo; o servidor identifica `device.id` e `device.ownerId` exclusivamente pelo hash SHA-256 do segredo do dispositivo.
- Dispositivos revogados (`REVOKED`) recebem `401 Unauthorized` e não podem consultar nem confirmar tarefas.

---

## 2. Consulta de Novas Tarefas (`GET /api/device/tasks/next`)

O fluxo Automate faz polling periódico (em intervalo configurado, ex.: 2–5 segundos) para:

```http
GET /api/device/tasks/next
Authorization: Device <provisioningSecret>
```

### Resposta quando não existem tarefas disponíveis (`200 OK`)

```json
{
  "task": null
}
```

### Resposta quando existe tarefa disponível (`200 OK`)

```json
{
  "task": {
    "taskId": "550e8400-e29b-41d4-a716-446655440000:OPERATION_STAGE_N_S",
    "ownerId": "owner-uuid",
    "deviceId": "device-uuid",
    "operationId": "550e8400-e29b-41d4-a716-446655440000",
    "taskType": "OPERATION_STAGE_N_S",
    "instruction": {
      "N": "0000000001",
      "S": "01"
    },
    "status": "CLAIMED",
    "attemptNumber": 1,
    "leaseId": "base64url-lease-token",
    "leaseExpiresAt": "2026-12-08T00:00:30.000Z",
    "availableAt": "2026-12-08T00:00:00.000Z",
    "result": null
  }
}
```

> **Importante:** Guarde `task.taskId` e `task.leaseId` imediatamente em variáveis do fluxo. Todas as confirmações subsequentes (`/received`, `/completed`, `/failed`) exigem esse `leaseId` ativo antes de `leaseExpiresAt`.

---

## 3. Leitura do Tipo de Tarefa (`task.taskType`)

Cada operação completa gera 4 tarefas independentes na fila, entregues uma a uma pelo endpoint `/next`:

| `task.taskType` | Etapa funcional | Formato de `task.instruction` |
|---|---|---|
| `OPERATION_STAGE_N_S` | Etapa 1 (N e S juntos na mesma tarefa) | `{ "N": "<1..500 chars>", "S": "<1..500 chars>" }` |
| `OPERATION_STAGE_O1` | Etapa 2 (O1 independente) | `{ "O1": "<1..500 chars>" }` |
| `OPERATION_STAGE_O2` | Etapa 3 (O2) | `{ "O2": "<1..500 chars>" }` |
| `OPERATION_ACCOUNT_PHONE` | Número configurado após O2 | `{ "phoneNumber": "86XXXXXXX" }` (ou `87XXXXXXX`) |

O Automate deve ler `task.taskType` e fazer dispatch por ramificação (`Switch` / `Expression`) apenas para esses quatro tipos conhecidos.

---

## 4. Leitura dos Dados da Instrução (`task.instruction`)

- Para `OPERATION_STAGE_N_S`: ler `task.instruction.N` e `task.instruction.S` (strings, preservando zeros à esquerda e até 500 caracteres cada).
- Para `OPERATION_STAGE_O1`: ler `task.instruction.O1` (string até 500 caracteres).
- Para `OPERATION_STAGE_O2`: ler `task.instruction.O2` (string até 500 caracteres).
- Para `OPERATION_ACCOUNT_PHONE`: ler `task.instruction.phoneNumber` (definido pelo servidor a partir do campo `PHONE` enviado no pedido da etapa 3 junto com O2, e disponibilizado como tarefa independente após O2 ser concluído).

---

## 5. Confirmação de Receção (`POST /api/device/tasks/:taskId/received`)

Logo após receber a tarefa de `GET /next` e antes de iniciar qualquer ação local no dispositivo, o Automate deve confirmar a receção:

```http
POST /api/device/tasks/{taskId}/received
Authorization: Device <provisioningSecret>
Content-Type: application/json

{
  "leaseId": "<task.leaseId>"
}
```

- Resposta esperada: `200 OK` com `{ "task": { ... "status": "RECEIVED" ... } }`.
- A entrega correspondente passa para `RECEIVED` em `integration_operation_deliveries`.
- O endpoint é idempotente para o mesmo `leaseId` enquanto a tarefa estiver em `RECEIVED`.

---

## 6. Confirmação de Conclusão (`POST /api/device/tasks/:taskId/completed`)

Após processar localmente a tarefa (na fase seguinte em que a ação real existir), confirmar conclusão:

```http
POST /api/device/tasks/{taskId}/completed
Authorization: Device <provisioningSecret>
Content-Type: application/json

{
  "leaseId": "<task.leaseId>",
  "result": {
    "status": "COMPLETED"
  }
}
```

- Campos permitidos em `result`: apenas `status`, `reasonCode`, `code` (nunca enviar dados sensíveis como `pin`, `otp`, `password`, `token`).
- Resposta esperada: `200 OK` com `{ "task": { ... "status": "COMPLETED" ... } }`.
- Só quando todas as quatro tarefas (`OPERATION_STAGE_N_S`, `OPERATION_STAGE_O1`, `OPERATION_STAGE_O2` e `OPERATION_ACCOUNT_PHONE`) estiverem `COMPLETED`, a operação pai transita de `WAITING_DELIVERY` para `COMPLETED`.

---

## 7. Comunicação de Falhas (`POST /api/device/tasks/:taskId/failed`)

Se o processamento da tarefa falhar no dispositivo:

```http
POST /api/device/tasks/{taskId}/failed
Authorization: Device <provisioningSecret>
Content-Type: application/json

{
  "leaseId": "<task.leaseId>",
  "failureClass": "TRANSIENT",
  "reasonCode": "APP_UNAVAILABLE"
}
```

- `failureClass`:
  - `"TRANSIENT"`: erro recuperável (rede local, timeout, app ocupada). Se `attemptNumber < maxAttempts`, o servidor reagenda com backoff exponencial (`RETRYING` -> `AVAILABLE`). Quando `attemptNumber >= maxAttempts`, converte para falha definitiva (`FAILED`).
  - `"DEFINITIVE"`: erro não recuperável (payload inválido, rejeição definitiva). Marca imediatamente como `FAILED` sem novas tentativas.
- `reasonCode`: código curto de diagnóstico (máximo 80 caracteres, sem valores operacionais nem segredos).
- Resposta (`200 OK`): `{ "task": { ... }, "retryScheduled": true | false }`.

---

## 8. Repetição Após Falhas de Rede

Se uma chamada `/received`, `/completed` ou `/failed` falhar por erro de rede (`timeout`, sem resposta HTTP, `502`/`503`):

1. O Automate deve manter localmente `(taskId, leaseId, resultado)` e repetir o mesmo pedido HTTP com backoff (ex.: 1s, 2s, 4s) **enquanto o `leaseExpiresAt` ainda não tiver expirado**.
2. Se receber `200 OK`, o pedido anterior pode já ter sido aplicado ou acabou de ser aplicado de forma idempotente — considerar concluído e limpar o estado local da tarefa.
3. Se receber `409 Conflict` (`Lease da tarefa inválido ou expirado`):
   - Significa que o lease expirou no servidor e a tarefa foi recuperada para nova tentativa (com outro `leaseId`) ou marcada como `FAILED`.
   - **Não** forçar conclusão: descartar o `leaseId` antigo e voltar ao ciclo normal de polling em `GET /api/device/tasks/next`.
4. Se receber `401 Unauthorized`: parar o loop e sinalizar que a credencial do dispositivo foi revogada ou é inválida.

---

## 9. Renovação do Lease (`POST /api/device/tasks/:taskId/renew`)

Quando uma tarefa demora mais tempo que a duração do lease (ex.: processamento demorado no dispositivo), o Android deve renovar o lease periodicamente para evitar que a tarefa seja recuperada e reatribuída a outro dispositivo.

### Pedido

```http
POST /api/device/tasks/{taskId}/renew
Authorization: Device <provisioningSecret>
Content-Type: application/json

{
  "leaseId": "<task.leaseId>"
}
```

### Validações do Servidor

- O dispositivo deve estar autenticado (header `Authorization: Device <secret>`).
- A tarefa deve pertencer ao dispositivo autenticado (`deviceId` e `ownerId` conferem).
- A tarefa deve estar no estado `CLAIMED` ou `RECEIVED`.
- O `leaseId` informado deve corresponder ao lease actual da tarefa.
- O lease não pode ter expirado (`leaseExpiresAt > now()`).

### Comportamento

- Se válido, o servidor actualiza `leaseExpiresAt = now() + leaseMs` (por defeito 30 segundos) e mantém a tarefa no estado actual (`CLAIMED` ou `RECEIVED`).
- Não altera `attemptNumber`, não altera a instrução, não altera o estado da tarefa.
- A renovação não conta como nova tentativa nem avança a tarefa.

### Respostas

- **200 OK** — Lease renovado com sucesso:
  ```json
  {
    "taskId": "uuid",
    "status": "RECEIVED",
    "leaseId": "base64url-lease-token",
    "leaseExpiresAt": "2026-12-08T00:00:30.000Z"
  }
  ```

- **409 Conflict** — Lease inválido, expirado, ou tarefa em estado terminal:
  ```json
  { "error": "Lease da tarefa inválido ou expirado." }
  ```

- **409 Conflict** — Tarefa em estado terminal (`COMPLETED`, `FAILED`, `AVAILABLE`):
  ```json
  { "error": "Tarefa não está num estado que permita renovação do lease." }
  ```

- **401 Unauthorized** — Dispositivo não autenticado ou revogado.
- **404 Not Found** — Tarefa não encontrada ou não pertence ao dispositivo.

### Comportamento Recomendado no Automate

- Iniciar renovação periódica (ex.: a cada 10–15 segundos) logo após receber a tarefa e confirmar com `/received`.
- Parar a renovação quando a tarefa transicionar para `COMPLETED`, `FAILED` ou quando o dispositivo decidir abandonar a tarefa.
- Se a renovação falhar com `409` (lease expirado), parar tentativas de renovação e voltar ao ciclo normal de polling em `GET /next`.

---

## 10. Tratamento de Tarefas Duplicadas

Como a entrega segue semântica *at-least-once* quando um lease expira ou ocorre falha de rede após processamento local:

1. O Automate deve manter uma pequena cache local (ex.: últimos `taskId` concluídos recentemente com sucesso ou já confirmados em `COMPLETED` localmente).
2. Ao receber uma tarefa com `taskId` já executado com sucesso anteriormente no dispositivo (por exemplo, o `/completed` perdeu a conexão antes da resposta `200`, o lease expirou e a mesma tarefa voltou em tentativa `attemptNumber = 2` com novo `leaseId`):
   - Confirmar `POST /api/device/tasks/{taskId}/received` com o **novo** `leaseId`.
   - Não reexecutar o efeito colateral duplicado no dispositivo se já tiver confirmação local de conclusão para o mesmo `taskId`.
   - Confirmar `POST /api/device/tasks/{taskId}/completed` com o **novo** `leaseId`.
3. O servidor garante que confirmações duplicadas com o mesmo `leaseId` são idempotentes (`200 OK`) e que confirmações atrasadas com `leaseId` antigo/expirado são rejeitadas (`409 Conflict`).

---

## 11. Trabalho Pendente (Fora do Âmbito desta Fase)

- Construção e exportação do fluxo real no aplicativo Automate (Android).
- Testes ponta-a-ponta em dispositivo Android real contra os endpoints `/api/device/tasks/*`.
- Implementação de ações reais no WhatsApp (explicitamente excluída da Fase 2).
