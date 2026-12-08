# API de integração de operações

Esta API permite que uma aplicação externa envie os dados operacionais de uma operação em três chamadas. A operação fica associada à conta identificada pela API key e ao dispositivo ativo autorizado dessa conta.

## Autenticação

Gere uma API key em **Definições → Integração API**. O segredo completo só é apresentado uma vez. Envie-o em cada chamada:

```http
Authorization: Bearer pnx_live_EXEMPLO
Idempotency-Key: pedido-001-etapa-1
Content-Type: application/json
```

As contas PENDING ou SUSPENDED não podem gerar nem utilizar credenciais. Nunca envie um identificador de conta no corpo: a conta é determinada pela API key.

## Fluxo em quatro entregas

### 1. N + S

```http
POST /api/integrations/operations
```

```json
{"N":"mensagem N","S":"mensagem S"}
```

`N` e `S` são campos independentes no cliente, mas são enviados juntos e chegam ao Android na mesma tarefa. Cada campo aceita de 1 a 500 caracteres.

O contrato aceita apenas `N` e `S`. Cada campo é uma string não vazia de no máximo 500 caracteres. A resposta não contém os valores operacionais e inclui o resumo de entregas:

```json
{
  "success": true,
  "operation_id": "uuid",
  "status": "WAITING_STAGE_2",
  "status_label": "Aguardando etapa 2 (O1)",
  "intake": {
    "stage_1_received": true,
    "stage_2_received": false,
    "stage_3_received": false,
    "all_received": false
  },
  "deliveries": [
    {
      "id": "uuid",
      "task_id": "uuid:OPERATION_STAGE_N_S",
      "task_type": "OPERATION_STAGE_N_S",
      "stage_label": "N/S",
      "status": "QUEUED",
      "status_label": "Na fila",
      "attempt_count": 0
    }
  ],
  "stages": {
    "OPERATION_STAGE_N_S": { "task_type": "OPERATION_STAGE_N_S", "status": "QUEUED" }
  },
  "delivery_summary": {
    "total_expected": 4,
    "created": 1,
    "pending": 0,
    "queued": 1,
    "claimed": 0,
    "received_by_device": 0,
    "retrying": 0,
    "completed": 0,
    "failed": 0
  },
  "delivery_stage": "OPERATION_STAGE_N_S",
  "delivery_status": "QUEUED",
  "message": "Etapa 1 recebida."
}
```

### 2. O1

```http
POST /api/integrations/operations/{operation_id}/stage-2
```

```json
{"O1":"mensagem O1"}
```

A operação tem de estar em `WAITING_STAGE_2`. O resultado passa a `WAITING_STAGE_3`.

### 3. O2

```http
POST /api/integrations/operations/{operation_id}/stage-3
```

```json
{"O2":"mensagem O2"}
```

A operação tem de estar em `WAITING_STAGE_3` e passa a `WAITING_DELIVERY` (aguarda confirmação efetiva das entregas pelo Android). **Enfileirar `O2` não conclui a operação**: o servidor regista `OPERATION_STAGE_O2` e `OPERATION_ACCOUNT_PHONE` (com o número e-Mola guardado nas definições da conta proprietária da API Key; o cliente não envia nem escolhe esse número), mas despacha primeiro `OPERATION_STAGE_O2`. `OPERATION_ACCOUNT_PHONE` permanece em estado `PENDING` na outbox e só fica elegível para despacho ao Android depois de o dispositivo confirmar `OPERATION_STAGE_O2` como `COMPLETED` (se `O2` falhar definitivamente, `PHONE` não é executada).

A operação só passa a `COMPLETED` quando todas as quatro tarefas obrigatórias (`OPERATION_STAGE_N_S`, `OPERATION_STAGE_O1`, `OPERATION_STAGE_O2` e `OPERATION_ACCOUNT_PHONE`) forem confirmadas como `COMPLETED` pelo dispositivo Android. Se alguma falhar definitivamente, a operação transita para `FAILED`, preservando o estado individual das restantes entregas em `deliveries` e `stages`.

Exemplo de resposta imediatamente após `stage-3` (com `O2` já encaminhada para a fila e `PHONE` ainda `PENDING` a aguardar a conclusão de `O2`):

```json
{
  "success": true,
  "operation_id": "uuid",
  "status": "WAITING_DELIVERY",
  "status_label": "Em entrega no Android",
  "intake": {
    "stage_1_received": true,
    "stage_2_received": true,
    "stage_3_received": true,
    "all_received": true
  },
  "delivery_summary": {
    "total_expected": 4,
    "created": 4,
    "pending": 1,
    "queued": 3,
    "claimed": 0,
    "received_by_device": 0,
    "retrying": 0,
    "completed": 0,
    "failed": 0
  },
  "delivery_stage": "OPERATION_ACCOUNT_PHONE",
  "delivery_status": "QUEUED",
  "message": "Etapa 3 recebida e encaminhada; aguarda confirmação do Android."
}
```

O Android consulta `GET /api/device/tasks/next` e confirma cada tarefa com `POST /api/device/tasks/:taskId/received`, seguido de `completed` ou `failed`. Veja o contrato completo em [android-automate-protocol.md](./android-automate-protocol.md). Os estados de receção dependem da confirmação efetiva do dispositivo; criar a operação não equivale a receção nem conclusão.

## Consulta e eliminação

- `GET /api/integrations/operations` lista as operações da conta autenticada (aceita filtros opcionais `status`, `from`, `to`, `limit`, `offset`).
- `GET /api/integrations/operations/{operation_id}/status` consulta o estado da operação e das quatro entregas independentes (`deliveries` e `stages`).
- `GET /api/integrations/operations/{operation_id}/events` consulta eventos sem valores protegidos.
- `DELETE /api/integrations/operations/{operation_id}/data` elimina definitivamente os dados operacionais e cancela itens ainda `PENDING` na outbox, mantendo o histórico e os estados da operação.

Os endpoints de consulta e eliminação nunca atravessam o limite da conta proprietária.

## Idempotência e erros

Cada etapa exige `Idempotency-Key`. Repetir a mesma chave com os mesmos dados devolve o resultado anterior; reutilizá-la com dados diferentes devolve `409 Conflict`. Uma etapa fora de ordem também devolve `409`.

- `400`: payload ou header inválido.
- `401`: API key ausente ou inválida.
- `403`: conta não ativa.
- `404`: operação inexistente ou pertencente a outra conta.
- `409`: conflito de idempotência, estado, dispositivo ativo único ou conta sem número e-Mola configurado na `stage-3`.
- `429`: limite de requisições excedido.
- `503`: fila temporária (Redis) indisponível no momento do encaminhamento; a operação e a intenção na outbox permanecem persistidas no PostgreSQL para recuperação posterior ou reenvio idempotente.

## Segurança

Os valores são tratados como dados operacionais não relacionados com autenticação financeira. Não são escritos em logs nem devolvidos em respostas públicas. Em produção, sirva a API exclusivamente sobre HTTPS.

As chamadas não fazem retransmissão automática de PINs, OTPs ou credenciais. A associação ao dispositivo usa o dispositivo ativo autorizado já existente na conta; esta fase não cria um novo protocolo de dispositivo.

## Integração com Lovable

Configure a URL base, a API key e um gerador seguro de `Idempotency-Key` no servidor da integração. Execute as chamadas sequencialmente, guarde apenas o `operation_id` e consulte o estado quando necessário. Não coloque a API key no JavaScript entregue ao navegador.
