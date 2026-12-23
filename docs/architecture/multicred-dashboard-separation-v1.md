# Multicred - separacao do Dashboard, Etapa 03B

Continuidade do PR #296, mantido em draft na branch
`codex/multicred-ui-modernization-v1`. Incremento sobre
`c46ac1e50ffde7918e8efdad733c728199cc8b92`, sem integrar outros PRs.

## Escopo

- Tres abas: Dashboard, Propostas e Clientes. Propostas permanece inicial.
- Os mesmos oito indicadores foram movidos da faixa comum para um componente
  exclusivo do Dashboard. Nao ha indicadores ou formulas financeiras novas.
- Propostas e Clientes nao renderizam indicadores gerenciais. A tabela compacta,
  linhas alternadas, CPF, menus, status, edicao, paineis e paginacao continuam.
- As abas suportam setas, Home/End e semantica tab/tablist/tabpanel.
- Dashboard e Propostas usam o mesmo componente e estado de filtros. Alternar
  abas nao limpa filtros, muda pagina ou inicia uma consulta adicional.
- Os indicadores continuam vindo da API, sobre todas as propostas filtradas,
  nao da quantidade de linhas renderizadas ou do limite da pagina.
- Loading e falha sao explicitos; em falha, indicadores da ultima consulta
  confirmada permanecem visiveis, sem alegar que refletem uma consulta falhada.

## Calendario personalizado

O teste adicional demonstrou uma falha preexistente no filtro de calendario:
no fuso America/Sao_Paulo, `new Date("2026-12-18")` representa o dia 17 local.
Aplicar startOfDay/endOfDay depois disso consultava o dia anterior.

O GET agora interpreta entradas `YYYY-MM-DD` como calendario local (acrescenta
`T00:00:00` antes do parser Date). Entradas com horario continuam com o parser
anterior. Isso mantem a mesma convencao de fuso dos filtros Hoje/Ontem existentes,
sem definir nesta etapa uma nova politica de fuso por empresa.

Nao houve alteracao em `buildMetrics`, `toMoney`, `toPositiveInt` ou POST.
Comparacao dos corpos AST, normalizando apenas CRLF/LF, confirmou igualdade
com o commit anterior. `buildMetrics` conserva SHA-256
`79ef83fb7982ae8f4d769c1cbdc28c44379ab1b8ebc4521687816fb5b454ca3c`.
PATCH/DELETE, servicos financeiros, schema e migrations nao foram modificados.

## Testes

- SSR do Dashboard: exatamente os oito indicadores anteriores, valores reais
  do DTO, filtros compartilhados, loading, ausencia de dados e falha.
- PostgreSQL: sete cenarios executados separadamente em UTC e America/Sao_Paulo.
  O novo cenario confere 66 registros filtrados no dia correto, comissao prevista
  de 66 x 25,50, igualdade integral dos indicadores em paginas/tamanhos distintos
  e ausencia de registros no dia seguinte. O mesmo par de fusos foi incluido
  no passo existente do CI, sem retries, skips ou aumento de timeouts.
- A primeira chamada de teste omitiu `period=custom` e foi corrigida para usar o
  contrato real. Depois disso, a falha de fuso foi reproduzida antes do patch.
- As 250 regressoes selecionadas anteriores foram reexecutadas sem falhas.
- Todas as fixtures e capturas sao sinteticas, locais e sem envios externos.

## Evidencias locais

- 11/11 testes unitarios; 7/7 integracoes PostgreSQL em cada um dos dois fusos;
  250/250 regressoes selecionadas; 14/14 cenarios de navegador.
- Verify (Prisma SQLite, TypeScript e ESLint), Prisma PostgreSQL, build e
  diff-check aprovados. Nenhuma nova migration foi criada ou aplicada nesta etapa.
- Comparacao em 1440x1000, mesma fixture e criterio de intersecao com o viewport:
  11 linhas visiveis na Etapa 03 e 13 na Etapa 03B (+2, aproximadamente 18%).
  A contagem inclui a ultima linha parcialmente visivel em ambas as capturas.
- Desktop 1440x1000, tablet 834x1112 e celular 390x844: navegacao pelas tres abas,
  filtros/status/periodo, totais independentes de 25/50/100, edicao e erros,
  sem overflow externo, erros de pagina ou requisicoes fora do localhost.

Capturas sinteticas:

- [Propostas antes, Etapa 03](../images/multicred-after-desktop.png)
- [Propostas depois](../images/multicred-03b-proposals-desktop.png)
- [Dashboard](../images/multicred-03b-dashboard-desktop.png)
- [Clientes](../images/multicred-03b-clients-desktop.png)
- [Dashboard no celular](../images/multicred-03b-dashboard-mobile.png)
- [Propostas no celular](../images/multicred-03b-proposals-mobile.png)
- [Propostas no tablet](../images/multicred-03b-proposals-tablet.png)
- [Detalhes](../images/multicred-03b-details-desktop.png)

O CI remoto deve ser conferido separadamente para o novo commit no mesmo PR.

## Limites e reversao

Permanecem os limites documentados na Etapa 03: paginacao dinamica por offset,
custo preexistente dos indicadores para grandes volumes, API de clientes limitada
e historico recente. Nao foram implementados anexos, averbacao ou novos campos.

Os PRs #293, #294 e #295, Atendimento, chatbot, OpenCredit, campanhas e producao
nao sao modificados. Nao ha dependencia, migration, backfill ou operacao externa
nova. Rollback: reverter apenas o commit desta etapa de aplicacao, sem acao no
banco. Isso tambem reverte o ajuste do filtro de calendario e restaura a faixa
anterior de indicadores. Nenhum rollback, merge ou deploy foi executado.
