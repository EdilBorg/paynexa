# Fase 2 — Etapa 1: contratos de operações

Esta etapa define contratos reutilizáveis pela futura API de receção. Não cria uma nova rota de receção nem inicia processamento assíncrono.

## Receção

O `POST /api/transactions` existente passa a exigir o header `Idempotency-Key` quando cria uma operação:

```http
Idempotency-Key: checkout-2026-0001
Content-Type: application/json
X-CSRF-Token: <token-da-sessao>
```

```json
{
  "reference": "ORDER-1001",
  "amount": 125.50,
  "currency": "MZN",
  "metadata": {
    "channel": "api"
  }
}
```

`Idempotency-Key` tem entre 1 e 128 caracteres e aceita letras, números, `.`, `_`, `:` e `-`. A mesma chave pertence ao escopo do utilizador proprietário. Quando presentes, `N`, `S`, `O1` e `O2` são strings numéricas estruturadas (9, 6, 6 e 6 dígitos), persistidas separadamente da metadata e cifradas com `OPERATIONS_ENCRYPTION_KEY`.

## Resposta

Uma criação nova devolve `201`; uma repetição equivalente devolve `200` com a mesma operação:

```json
{
  "transaction": {
    "id": "uuid",
    "idempotencyKey": "checkout-2026-0001",
    "reference": "ORDER-1001",
    "amount": 125.50,
    "currency": "MZN",
    "status": "PENDING",
    "result": null,
    "createdAt": "timestamp",
    "updatedAt": "timestamp"
  }
}
```

Reutilizar a chave com conteúdo diferente devolve `409`. O contrato de resposta de criação não inclui `metadata`, dados operacionais cifrados, password, cookie ou token.

## Estados

| Estado | Transições permitidas | Terminal |
|---|---|---|
| `PENDING` | `PROCESSING`, `CANCELLED` | Não |
| `PROCESSING` | `COMPLETED`, `FAILED`, `CANCELLED` | Não |
| `COMPLETED` | Nenhuma | Sim |
| `FAILED` | Nenhuma | Sim |
| `CANCELLED` | Nenhuma | Sim |

Falha `TRANSIENT` é resultado de uma tentativa e pode permitir novo processamento enquanto a política de tentativas não estiver esgotada. Falha `DEFINITIVE` não permite repetição automática. A fila e o worker serão implementados em etapa posterior.

## Histórico e tentativas

Eventos seguros contêm apenas identificadores, tipo, estados, reason code e timestamps. Tentativas contêm número, resultado, classe de falha, reason code e tempos. Os dados `N`, `S`, `O1` e `O2` pertencem exclusivamente ao bloco operacional do detalhe da operação.

## Consultas

`createOperationQueries` expõe cinco operações para futuros controllers:

- `listOperations(user, filters)`
- `getOperation(user, operationId)`
- `listHistory(user, operationId)`
- `listAttempts(user, operationId)`
- `summarize(user, filters)`
- `getOperationalData(user, operationId)`
- `deleteOperationalData(user, operationId)`

Todas verificam primeiro o proprietário da operação. Os resumos são calculados depois do escopo, nunca sobre dados globais para uma conta.
