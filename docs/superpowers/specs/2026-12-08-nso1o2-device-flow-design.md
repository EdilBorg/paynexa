# Fluxo N/S/O1/O2 e entrega Android — Design

## Intenção

Receber N e S juntos, depois O1 e O2 individualmente, através da API Key da conta, e entregar cada etapa ao dispositivo Android ativo dessa mesma conta. Após O2, o servidor lê o número e-Mola da conta e entrega-o como tarefa separada.

## Objetivos

- Limitar cada valor a 500 caracteres no contrato frontend/cliente e no backend.
- Preservar a sequência, ownership, idempotência e autenticação já existentes.
- Reutilizar a única fila de tarefas Redis/in-memory, leases e retries atuais.
- Expor no payload Android o `taskId`, `operationId`, sessão/identificador da operação, tipo da etapa e dados legíveis.
- Guardar novas mensagens operacionais em JSONB legível, mantendo colunas cifradas históricas sem as apagar.
- Atualizar o estado de entrega conforme o Android confirma receção, conclusão ou falha.

## Fora de escopo

- Ações reais no WhatsApp ou Automate.
- Nova fila, novo protocolo de autenticação, redesign, deploy ou migração de dados de produção.
- Remoção de hash de API Keys, HMAC de sessão, CSRF, validação de origem, rate limiting, autenticação de dispositivos ou TLS.

## Abordagens consideradas

1. Criar uma fila específica para integrações: rejeitada porque duplicaria Redis, leases e retries existentes.
2. Reutilizar `transactions`: rejeitada porque mistura o contrato legado com `integration_operations` e não garante o vínculo explícito ao dispositivo da operação.
3. Enfileirar a partir do serviço de integração usando a fila existente: escolhida porque mantém a sequência no modelo atual e centraliza entrega, idempotência e recuperação no mecanismo já testado.

## Desenho aprovado

`integrationOperationService` valida a etapa e a API Key, obtém o dispositivo ativo e grava a etapa em JSONB. Para uma criação nova, enfileira uma tarefa `OPERATION_STAGE_N_S`, `OPERATION_STAGE_O1`, `OPERATION_STAGE_O2` ou `OPERATION_ACCOUNT_PHONE`. N/S ocupa uma tarefa única; O1, O2 e o número ocupam tarefas separadas. O cliente Android continua a usar `/next`, `/received`, `/completed` e `/failed`.

O número é obtido exclusivamente por `userRepository.getSettings(user.id)` depois de O2; nunca vem do corpo da requisição. A tarefa conserva `ownerId`, `deviceId` e `operationId`, e o serviço de tarefas verifica a associação antes de enfileirar ou confirmar.

As colunas `operational_data_encrypted` e os fingerprints existentes permanecem para compatibilidade histórica. Uma migration incremental adiciona colunas JSONB para novas gravações e campos de entrega; não converte nem elimina registos antigos.

## Estados de entrega

O estado persistido identifica a última etapa entregue e o resultado (`QUEUED`, `RECEIVED`, `COMPLETED`, `RETRYING`, `FAILED`). O estado da operação continua a representar a sequência de entrada; uma operação só é apresentada como entregue/concluída no encaminhamento quando a confirmação do Android chegar.
