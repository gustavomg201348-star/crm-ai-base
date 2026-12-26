# Multicred - modernizacao visual, Etapa 03

Registro historico da entrega inicial. A integracao final com o #295 e a main
atual esta documentada em [UI final integration](multicred-ui-final-integration.md).
As referencias abaixo ao #295 ainda pendente descrevem apenas aquela entrega.

Base: `1f5d623e4b6384496d1bd45c9a9683dcb454c982`.
Branch: `codex/multicred-ui-modernization-v1`.

## Escopo e isolamento

Esta entrega reorganiza a interface existente de Produtos Financeiros >
Multicred. Nao cria modelos, migrations, anexos, importacao, regras financeiras,
eventos de atendimento ou integracao externa. Os PRs #293, #294 e #295 nao sao
modificados. Nao incorpora antecipadamente o pacote de integridade do #295.
Nao ha publicacao, ativacao de chatbot/OpenCredit, merge ou deploy.

O componente Multicred, seus formularios existentes, tipos e constantes foram
extraidos de `src/app/page.tsx`. Os contratos de leitura e escrita continuam
sendo os das APIs existentes. A pagina principal mantem o gate ADMIN.
Nao foram alterados os handlers POST/PATCH/DELETE de propostas, a validacao
financeira do servidor ou os servicos compartilhados com CLT/Atendimento.
Uma verificacao pontual por AST confirmou equivalencia dos corpos do POST e
dos parsers financeiros com a base. Essa verificacao nao congela codigo legado
nos testes: a integracao posterior do #295 deve preservar suas correcoes.

## Interface

- Tabela sem cards por proposta, com linhas de 52 px, fundos alternados em azul
  suave, destaque de hover e selecao de status pela operacao PATCH existente.
- Cliente/CPF com copia por comando explicito; banco/produto e contrato.
- Abas Propostas/Clientes preservadas. Indicadores existentes em faixa compacta.
- Busca por nome, CPF, proposta ou contrato. Filtros avancados e atalhos de
  bancos/produtos recolhidos por padrao, sem remover seus campos e operacoes.
- Detalhes e historico em painel lateral. Edicao em dialogo lateral sem sair da
  listagem, com confirmacao real, preservacao dos dados em falhas e trava local
  contra submissao duplicada durante a requisicao.
- Menu de tres pontos: detalhes, editar, historico e a exclusao administrativa
  ja existente com confirmacao. Nao adiciona formas novas de excluir dados.
- Escape, navegacao por teclado, foco contido nos dialogos e retorno ao controle
  anterior. Tabela com rolagem horizontal interna; cliente fixo no celular.
- Clientes fora dos primeiros 100 recebidos continuam identificados ao editar
  sua proposta. A selecao de outro cliente nao reaproveita `contactId` anterior.

## Semantica dos campos e dependencias

| Coluna/acao | Implementacao nesta etapa |
| --- | --- |
| Cliente / CPF | `multicredClient` ou contato ja associado, sem inferir identidade |
| Banco / produto | Campos existentes, incluindo numero do contrato |
| Valor bruto | Indisponivel: `—`; nao usa `amount` nem presume que financiado = bruto |
| Valor liquido | Somente `releasedAmount`; null permanece `—`, zero permanece zero |
| Cadastro | `createdAt`, formatado para America/Sao_Paulo |
| Averbacao | Indisponivel: `—`; nao usa `updatedAt` ou data de cadastro |
| Anexos | Indisponivel: `—`; nao apresenta contagem zero como fato conhecido |
| Status | Enumeracao e PATCH existentes |
| Historico | Registros retornados pela API atual, limitada aos 12 mais recentes |

Os controles de alterar averbacao e documentos/prints **nao sao expostos**,
pois nao ha suporte de persistencia/API. Etapas seguintes devem definir campos,
autorizacao, historico, armazenamento, limites e retencao antes de disponibilizar
essas acoes. O painel de edicao continua exibindo os valores financiado, da operacao,
comissao e demais campos existentes sob suas denominacoes corretas.

Valores Decimal persistidos sao apresentados nos inputs em notacao com virgula,
sem agrupamento. Isso evita que a API legada remova o ponto de um valor intacto
ao editar outro campo, e e compativel com o parser estrito do #295. Nao substitui
a validacao financeira do servidor. A integridade, as ambiguidades de cadastro e
os vinculos legados continuam sujeitos a revisao e integracao separada do #295.
Nao foi adicionada associacao automatica por telefone ou novo fluxo de cadastro.

## Paginacao e compatibilidade de leitura

GET `/api/proposals` aceita, de forma opt-in, `page` e `pageSize` (25/50/100).
Sem ambos, preserva a resposta legada, os indicadores e o limite de 100 itens.
No modo novo retorna tambem:

```json
{ "pagination": { "page": 1, "pageSize": 25, "total": 155, "hasMore": true } }
```

`companyId` vem exclusivamente da sessao autenticada. AGENT/SUPERVISOR continuam
sem acesso. Entradas invalidas retornam 400; paginas alem do total sao limitadas
a ultima pagina antes de calcular o offset. A ordenacao inclui ID como desempate.
Os filtros e indicadores abrangem o conjunto filtrado, nao apenas a pagina.
A busca inclui contrato/proposta e CPF formatado; nomes nao dependem de caixa
no PostgreSQL. O modo de busca e compativel com a geracao Prisma SQLite.

Trata-se de paginacao **dinamica por offset**, nao de snapshot. Alteracoes
concorrentes podem mudar a posicao de registros entre consultas. A leitura dos
indicadores continua com o custo preexistente de carregar as linhas financeiras
filtradas: esta etapa nao resolve agregacao em volumes muito altos ou cria
dashboards. A paginacao de clientes e a expansao do historico exigem escopos
separados; esta paginacao e da esteira de propostas.

O loader invalida respostas antigas e leituras de outra sessao/empresa. A
projecao de linhas, indicadores, filtros e contatos e vinculada ao escopo da
sessao; a troca real de usuario/empresa limpa esse estado e remonta o componente.
Falha
de rede ou payload invalido nao limpa registros, indicadores ou pagina anterior.
A navegacao de paginas fica bloqueada enquanto resultados antigos sao mantidos
apos erro. Payload legado sem metadados preserva linhas recebidas, mas nao
inventa total de paginas ou botoes de navegacao.

## Testes e evidencias

- `src/lib/multicred-ui.test.ts`: apresentacao, ausencia de inferencias de dados,
  SSR da tabela real, inputs, cliente original, paginacao, payload legado,
  falhas e respostas fora de ordem, fronteira de leitura.
- `src/lib/multicred-ui-postgres.integration.ts`: rotas reais autenticadas,
  132 propostas proprias + 137 de outra empresa, ordenacao empatada, paginas
  alem de 100, filtros, CPF/contrato, permissoes e ausencia de writes no GET.
- `scripts/test-multicred-ui.cjs`: navegador real com fixture sintetica, busca,
  filtros, 25/50/100, mudanca de status, edicao sem inflar valores, erros
  controlados, painel, historico, foco, desktop/tablet/celular e capturas. Inclui
  resposta atrasada da empresa anterior depois de logout/login em outra empresa.

Os testes unitarios e PostgreSQL sao incluidos de forma aditiva no CI existente.
O banco `qevora_multicred_ui_test` e exclusivo, com apenas a cadeia de migrations
existente. A criacao desse ambiente local e de CI foi autorizada expressamente.
Os testes de navegador sao locais e requerem Playwright externo ao pacote;
nenhuma dependencia de producao ou lockfile foi alterado para essa ferramenta.

Capturas utilizam somente nomes, CPFs, telefones e propostas ficticios:

- [Antes, desktop](../images/multicred-before-desktop.png)
- [Depois, desktop](../images/multicred-after-desktop.png)
- [Depois, celular](../images/multicred-after-mobile.png)
- [Depois, tablet](../images/multicred-after-tablet.png)
- [Detalhes, desktop](../images/multicred-details-desktop.png)

Comparacao em 1440x1000: a tela anterior nao mostrava linhas de propostas sem
rolagem; a tabela nova mostrou 11 linhas no primeiro viewport. Em celular a
rolagem horizontal fica dentro da tabela e os valores dos indicadores continuam
legiveis. O clipboard do sistema nao e lido ou alterado pelos testes: somente
o callback de copia e observado. Toda rede do navegador e restrita ao localhost.

Os dois canais nativos de automacao falharam ao inicializar o kernel local;
as verificacoes foram executadas com Playwright disponivel e Edge headless.
O servidor `next dev` apresentou erro preexistente de bundling `node:crypto`
na instrumentacao de OpenCredit. Nenhum codigo OpenCredit foi alterado para
contornar isso: a validacao usa a compilacao de producao local, com os workers
externos desativados e credenciais exclusivamente sinteticas.

## Execucao local e reversao

### Resultado local final

- 10/10 testes unitarios da interface/loader e 6/6 integracoes PostgreSQL.
- 250/250 regressoes selecionadas de contatos, campanhas, chatbot, inbound,
  Atendimento e validacao OpenCredit, sem chamadas externas.
- 12/12 cenarios no Edge: desktop 1440x1000, tablet 834x1112 e celular 390x844;
  nenhum erro de pagina ou requisicao externa.
- `verify` (Prisma SQLite, TypeScript, ESLint), Prisma PostgreSQL, build e
  `git diff --check` aprovados. A cadeia existente de 51 migrations foi aplicada
  somente aos bancos descartaveis autorizados.
- Uma execucao inicial de `verify` usou URL PostgreSQL para o schema SQLite e
  falhou com P1012; a variavel do comando foi corrigida, sem alterar o schema.
- O cenario de navegador que troca duas buscas com um resultado detectou uma
  espera incorreta do teste: aguardar apenas uma linha nao aguardava o novo
  resultado. A espera passou a identificar o cliente esperado antes da edicao;
  a assertion original foi mantida. Nao ha retry automatico.

Estes resultados sao locais; a CI remota deve ser verificada separadamente no PR.

Use exclusivamente um PostgreSQL descartavel local e a cadeia ja existente,
com autorizacao previa. Gere o cliente PostgreSQL. O fixture recusa hosts ou
nomes de banco fora de sua allowlist; `MULTICRED_UI_FIXTURE=1` e uma senha de
teste explicita sao obrigatorios. Nao substitua os guards por uma URL real.

```powershell
$env:MULTICRED_UI_FIXTURE = '1'
$env:MULTICRED_UI_TEST_PASSWORD = '<senha sintetica com pelo menos 16 caracteres>'
node --import tsx scripts/multicred-ui-fixture.ts
# Com o build local em http://127.0.0.1:3109, com o mesmo AUTH_SECRET/DB:
$env:MULTICRED_UI_BROWSER_TEST = '1'
$env:MULTICRED_UI_BASE_URL = 'http://127.0.0.1:3109'
$env:PLAYWRIGHT_MODULE_PATH = '<modulo Playwright instalado fora do repositorio>'
# Opcional para um Edge ja instalado:
$env:MULTICRED_UI_BROWSER_CHANNEL = 'msedge'
node scripts/test-multicred-ui.cjs
```

A fixture ja existente nao e recriada ou corrigida automaticamente. Os testes
restauram somente banco/status da proposta sintetica alterada, sem apagar sua
trilha. Nao usam dados, tokens ou integrações de clientes reais.

Rollback: reverter apenas este commit de aplicacao. Nao ha migration reversa,
backfill ou dados de cliente para desfazer. A resposta legada da API permite
reverter a interface sem alterar o banco. Integrar posteriormente o #295 exige
preservar seus validadores/transacoes ao reconciliar o GET desta entrega; nao
substituir a rota inteira por uma copia antiga. Nenhum rollback automatico ou
operacao de producao foi executado.
