# Paynexa

Plataforma de gestão e processamento de operações. Este repositório contém a fundação da Fase 1, Etapa 1, sem funcionalidades de negócio.

## Tecnologias previstas

- Node.js e Express para o backend;
- PostgreSQL para persistência;
- HTML, CSS e JavaScript para o frontend;
- Redis e BullMQ numa etapa posterior.

## Arquitetura inicial

```text
paynexa/
├── backend/
│   ├── src/
│   │   ├── config/       # Configuração da aplicação e ambiente
│   │   ├── controllers/  # Reservado para controladores HTTP
│   │   ├── middleware/   # Reservado para middleware
│   │   ├── routes/       # Reservado para rotas de negócio
│   │   ├── services/     # Reservado para regras de negócio
│   │   ├── app.js        # Instância Express e middleware base
│   │   └── server.js     # Arranque do servidor HTTP
│   └── tests/            # Testes automatizados do backend
├── frontend/
│   └── public/
│       ├── css/
│       ├── js/
│       └── index.html
├── .env.example
├── .gitignore
├── package.json
└── README.md
```

O endpoint `GET /health` é exclusivamente técnico. A autenticação e a base PostgreSQL desta etapa cobrem apenas a fundação de segurança; dashboards, Redis, BullMQ e a fila operacional ficam para etapas posteriores.

## Backend e rotas

- `POST /api/auth/register` — cria uma conta `MERCHANT` em estado `PENDING`.
- `POST /api/auth/login` — valida credenciais e cria sessão num cookie assinado, HttpOnly e SameSite Strict.
- `POST /api/auth/logout` — invalida a versão da sessão atual.
- `GET /api/auth/me` — devolve a identidade autenticada sem a palavra-passe.
- `GET /api/users` — lista utilizadores, apenas para administradores ativos.
- `PATCH /api/users/:id/status` — aprova, suspende ou reativa utilizadores, apenas para administradores ativos.
- `PATCH /api/users/me` — rejeita tentativas de alterar `role` ou `status` pelo próprio utilizador.
- `GET/POST /api/transactions` — operações do comerciante autenticado; administradores ativos podem consultar globalmente.
- `PATCH /api/transactions/:id` — altera estado apenas dentro do escopo autorizado.

O `merchant_id` das transações é sempre obtido de `request.user.id` no servidor. Não é aceite do frontend para determinar propriedade.

## PostgreSQL

As migrações ficam em `database/migrations`. Para as executar, configure `DATABASE_URL` num `.env` local e use:

```bash
npm run db:migrate
```

As tabelas `users`, `user_settings`, `transactions` e `audit_logs` usam UUIDs, chaves estrangeiras, restrições, índices e timestamps. `user_settings` contém apenas um objeto JSON genérico; não existem campos `mpesa_number` ou `emola_number`. Os campos operacionais temporários `N`, `S`, `O1` e `O2` não fazem parte do schema e são rejeitados na entrada de metadados de transações.

## Requisitos

- Node.js 20 ou superior;
- npm 10 ou superior.

## Instalação e execução

```bash
npm install
cp .env.example .env
npm run db:migrate
npm start
```

O servidor ficará disponível em `http://localhost:3000`. A interface estática pode ser aberta em `http://localhost:3000/` e a verificação técnica em `http://localhost:3000/health`.

Para desenvolvimento com reinício automático:

```bash
npm run dev
```

## Testes

```bash
npm test
```

Os testes usam o runner nativo `node:test`, evitando uma dependência adicional nesta etapa.

## Configuração e segurança

Nunca guardar credenciais reais no repositório. O ficheiro `.env` é ignorado pelo Git; usar `.env.example` apenas como referência de nomes e valores de exemplo.

Esta etapa não configura serviços externos, não cria recursos de infraestrutura e não liga o projeto a repositórios remotos.
