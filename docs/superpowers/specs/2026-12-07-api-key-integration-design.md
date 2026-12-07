# Integração API por API Key — Design

## Objetivo

Permitir que contas `ACTIVE` recebam operações externas por `POST /api/transactions` com `Authorization: Bearer API_KEY`, preservando o contrato exclusivo `N`, `S`, `O1` e `O2` e os mecanismos atuais de idempotência e encriptação.

## Abordagem aprovada

As credenciais vivem numa tabela própria `api_keys`, com hash seguro, prefixo não secreto, estado e timestamps. Cada conta terá no máximo uma credencial ativa; a rotação revoga a anterior antes de criar a substituta. O segredo completo só será devolvido na resposta de criação.

A autenticação Bearer será um middleware separado da autenticação por sessão. Apenas o `POST /api/transactions` aceitará API key; as rotas web continuam protegidas por sessão e CSRF. O rate limit será mantido em memória, seguindo o padrão atual, sem adicionar Redis ou dependências.

## Não-objetivos

- Não alterar o contrato operacional.
- Não guardar segredos em `user_settings`, logs, auditorias ou respostas posteriores.
- Não remover autenticação de sessão ou CSRF.
- Não executar migrations, operações financeiras, deploy, commit ou push nesta tarefa.
