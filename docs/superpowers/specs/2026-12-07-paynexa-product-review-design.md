# Paynexa — revisão integral do produto

## Intenção

Dar à Paynexa uma superfície operacional coerente com os contratos já existentes no backend: autenticação, dashboard, operações, dispositivos e gestão administrativa. O objetivo é reduzir a distância entre o que a API já suporta e o que a pessoa utilizadora consegue descobrir e executar, sem criar dados fictícios nem alterar o modelo de segurança.

## Diagnóstico local

- O backend já possui autenticação, estados `PENDING`/`ACTIVE`/`SUSPENDED`, isolamento por conta, dashboards reais, histórico filtrável e paginado, detalhe com tentativas/eventos seguros, gestão de utilizadores, dispositivos e fila Redis.
- O frontend atual é uma única vista de acesso e dashboard, sem navegação por áreas, gestão de utilizadores, dispositivos ou definições; também mistura demasiados indicadores no mesmo nível e usa terminologia de comerciante no registo e no perfil.
- `MERCHANT`, `merchant_id`, `owner_id` e os nomes de tabelas/enums são contratos persistentes nas migrations e nos testes. Nesta entrega permanecem internos; a interface usa “conta”/“utilizador” e nenhuma API pública nova expõe “comerciante”. Migrations históricas não serão alteradas nem executadas.
- Auditoria existe como escrita e consulta por entidade no backend, mas não há endpoint administrativo de listagem global. A área de administração só poderá mostrar auditoria se houver um contrato seguro para isso; não será criada uma fonte paralela de eventos.

## Objetivos

- Shell responsivo com sidebar, navegação clara e vistas Dashboard, Operações, Dispositivos, Administração e Definições conforme permissões.
- Tema dark financeiro: navy profundo, grafite, superfícies escuras, cyan funcional, tipografia legível, divisores discretos e sem emojis.
- Dashboard com métricas reais de hoje, ontem, acumulado, concluídas e falhadas; gráfico e histórico continuam a usar a API.
- Operações com pesquisa, filtros, paginação, estados vazios/erro/loading e detalhe seguro.
- Dispositivos com consulta, estado, última atividade e revogação apenas através dos contratos existentes.
- Administração com visão global, lista de contas e aprovação/suspensão através dos endpoints existentes.
- Definições limitadas à informação de conta já suportada; não inventar campos editáveis.
- Preservar CSRF, cookies HttpOnly, autorização, auditoria, isolamento e proibição de payloads sensíveis.

## Não objetivos

- Reescrever a stack em React ou adicionar dependências pesadas.
- Alterar roles, colunas, relações, migrations aplicadas, PostgreSQL ou Redis.
- Criar automação de PIN/OTP/códigos financeiros, integrações externas, páginas de vendas ou deploy.
- Exibir operações ou métricas que não venham da API.

## Direção visual

Dense analyst workspace / clinical finance: uma área de trabalho operacional, com navegação lateral fixa em desktop, topbar compacta e conteúdo em painéis agrupados por função. O cyan só comunica foco, ação e estado; tabelas e timelines têm prioridade sobre cartões decorativos. Em mobile, a sidebar torna-se uma barra superior horizontal/colapsada e tabelas conservam a leitura através de overflow controlado.

## Abordagens consideradas

1. Reescrita em React: descartada; acrescenta uma nova stack para um frontend pequeno e aumenta risco sem benefício funcional comprovado.
2. Ajustes incrementais na SPA atual: escolhido; mantém vanilla JS, contratos e testes, mas separa dados, navegação e renderização em módulos pequenos.
3. Apenas documentação/recomendações: descartada porque os contratos necessários já existem e a solicitação pede implementação verificável.

## Critérios de aceitação

1. Uma conta `PENDING` pode iniciar sessão mas não vê funcionalidades protegidas; `SUSPENDED` também não acede ao dashboard.
2. Utilizador ativo vê apenas os seus dados; administrador vê o âmbito global e pode gerir estados.
3. Dashboard não tem números hard-coded e mostra estado de carregamento, vazio e erro.
4. Todas as vistas expostas têm navegação, foco visível, controles funcionais e layout responsivo.
5. A pesquisa por “merchant”/“comerciante” no frontend e documentação nova devolve zero ocorrências; ocorrências persistentes são documentadas como contratos históricos.
6. `npm test` e as verificações HTTP/browser executadas nesta entrega passam, ou qualquer limitação é reportada com evidência.
