# Paynexa Fase 1 Completion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan.

## Goal

Concluir a fundação da Fase 1 com CSRF, bootstrap administrativo, validação recursiva, estados, auditoria, frontend básico e testes em memória.

## Constraints

- Não configurar, iniciar, testar ou migrar PostgreSQL.
- Não instalar dependências.
- Não implementar Redis, BullMQ, MacroDroid ou Fase 2.
- Preservar repositories injetáveis e isolamento por comerciante.

## Tasks

1. **Adicionar testes de segurança e domínio em memória**
   - Expandir `backend/tests/app.test.js` para CSRF, auditoria, transições, metadata, isolamento e frontend estático.
   - Criar `backend/tests/security.test.js` para validação recursiva, estados e bootstrap administrativo.
   - Confirmar que os novos testes falham antes da implementação.

2. **Implementar CSRF**
   - Criar `backend/src/security/csrf.js` e `backend/src/middleware/csrf.js`.
   - Adicionar `GET /api/auth/csrf` e aplicar proteção a logout, alterações de utilizadores e operações.
   - Validar origem/referer sem quebrar os endpoints públicos.

3. **Implementar bootstrap do primeiro administrador**
   - Criar `backend/src/cli/bootstrapAdmin.js` e script `admin:bootstrap`.
   - Estender o repository para contar ADMINs e criar explicitamente apenas o primeiro.
   - Registar a ação via audit repository; não executar o comando.

4. **Implementar validação de metadata e máquina de estados**
   - Tornar a validação recursiva e limitada.
   - Criar `backend/src/domain/transactionStates.js`.
   - Aplicar estado esperado no controller/repository e auditar alterações.

5. **Implementar frontend básico**
   - Substituir o HTML/CSS/JS placeholder por uma interface vanilla responsiva.
   - Integrar registo, login, sessão, logout e mensagens de estado.

6. **Atualizar documentação**
   - Atualizar README para refletir a implementação real, bootstrap, CSRF, testes e limites da Fase 2.

7. **Verificar e entregar**
   - Executar `npm test` sem PostgreSQL.
   - Rever diff, fazer scan heurístico de segredos e confirmar `git status`.
   - Commitar e fazer push somente para `origin/feature/paynexa-fase-1`.
