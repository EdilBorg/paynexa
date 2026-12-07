# Paynexa Fase 1 — Design

## Intenção

Completar a fundação de autenticação, autorização, validação, auditoria e interface básica sem introduzir PostgreSQL executável, filas ou integrações da Fase 2.

## Objetivos

- Proteger mutações autenticadas com CSRF associado à sessão.
- Criar o primeiro administrador apenas por procedimento administrativo controlado.
- Rejeitar recursivamente os campos operacionais temporários `N`, `S`, `O1` e `O2`.
- Centralizar e aplicar transições válidas de operações.
- Auditar ações administrativas e alterações relevantes.
- Disponibilizar registo, login, sessão, logout e estados de conta no frontend vanilla.

## Não objetivos

PostgreSQL, migrações, Redis, BullMQ, MacroDroid, dashboards, relatórios, pagamentos e deploy permanecem fora desta fase.

## Abordagem

Mantém-se Express, repositories injetáveis, testes com memória e dependências nativas. CSRF usa um token derivado da sessão HMAC e enviado no header `X-CSRF-Token`; cookies continuam `HttpOnly`. O bootstrap administrativo recebe dados por ambiente, nunca por credenciais embutidas no código ou argumentos visíveis.

## Limites de segurança

Metadata aceita apenas JSON estruturado dentro dos limites definidos em `validation.js`. A auditoria recebe apenas ações, IDs e estados; nunca recebe password, cookie, token ou metadata operacional.

## Critérios de aceitação

1. Mutação autenticada sem token ou com origem/token inválido devolve `403`.
2. Registo e login públicos continuam funcionais, com validação de origem quando fornecida.
3. O bootstrap falha se já existir qualquer ADMIN e regista o primeiro ADMIN criado.
4. Qualquer chave temporária, em qualquer profundidade, é rejeitada.
5. Estados terminais não podem ser reabertos e transições fora do mapa são rejeitadas.
6. Contas operacionais continuam limitadas às próprias operações.
7. A interface cobre registo, login, sessão, logout e PENDING/ACTIVE/SUSPENDED.
8. `npm test` passa sem PostgreSQL.
