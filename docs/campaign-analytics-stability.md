# Correção 11 — estabilidade do analytics de campanhas

Base: `25064aeb2057dd114c07604ebc20d6a76f618614` (inclui PRs #287 e #288).
Escopo: consultas analíticas, telemetria técnica e testes. Sem alteração visual,
regra comercial, credencial, índice, schema, migration, worker ou dados históricos.

## Reprodução e evidências

O job remoto `149559250163`, run `48660343278`, falhou no teste original 23
(`thousands of recipients use bounded results and aggregate counts`), em
11.418,59 ms, com SQLSTATE `57014`, explicitamente `statement timeout`.
O stack apontou `tx.campaign.findMany()` e `Promise.all (index 6)`. Essa posição
não prova que a consulta do seletor de campanhas foi a responsável: a transação
compartilha uma conexão e o lote contém seis consultas analíticas anteriores.

No checkout detached da base, sem alterar teste, fixture ou timeout, a suíte original
teve 27 PASS / 1 FAIL. O mesmo teste 23 expirou a transação de 20 s (P2028; cerca de
21.005 ms desde o início). A duração do teste inclui construção do fixture e não
deve ser confundida com o tempo de um statement.

Em fixture separado de 3.000 destinatários com interações proporcionais:

- Antes do ANALYZE explícito: `57014`, aproximadamente 10.017 ms, sem resposta parcial.
- Após ANALYZE: cerca de 9.326 ms no dashboard, seis statements de aproximadamente
  1,44–1,75 s executados em sequência. Estatística atualizada ajudou, mas não
  removeu o trabalho redundante nem garantiu margem operacional.
- Três chamadas de `pg_sleep(0.05)` via Promise.all na mesma transação usaram o
  mesmo backend PID, aproximadamente 194 ms totais. Não houve paralelismo efetivo.

Ambiente local: Node 20.20.2, PostgreSQL 17.10, timezone efetivo UTC e cadeia real
de 51 migrations. CI utiliza PostgreSQL 18 e Node 20. Nenhum EXPLAIN foi executado
em produção. O cluster local é exclusivo, em loopback:55432, com dados sintéticos.

## Diagnóstico dos planos

EXPLAIN ANALYZE BUFFERS da base, com estatísticas atualizadas, mostrou:

| Destinatários | Total: execução | Logs: execução | Shared hits do total |
| --- | ---: | ---: | ---: |
| 100 | 11,87 ms | 11,89 ms | 2.240 |
| 1.000 | 273,03 ms | 271,47 ms | 23.093 |
| 3.000 | 1.552,05 ms | 1.853,81 ms | 71.078 |

Em 3.000 havia estimativas de 1–2 linhas onde existiam centenas ou milhares.
A junção de `candidates` com a prova agregada de consistência levou a Nested Loop
e recálculos da agregação. Somado à repetição da mesma CTE em seis statements,
isso amplificava o custo. As contagens correlacionadas de unicidade usam índices
existentes, mas também eram refeitas junto da cadeia inteira.

Uma versão intermediária que apenas compartilhou a CTE e removeu o primeiro
self-join ainda escolheu Nested Loops entre atividade/base e eventos/filtered:
em 5.000, descartou milhões de pares e chegou a cerca de 7,2 s, com spill temporário.
Essa versão foi investigada e substituída antes da publicação; suas amostras não
foram misturadas ao benchmark final. O plano sustenta a remoção desses joins,
em vez de simplesmente aumentar timeout ou forçar um método de join.

A razão estatística exata de cada estimativa baixa não foi isolada por coluna.
Está comprovado o mecanismo de amplificação nos planos observados. Não se atribuem
todos os episódios históricos de 503, nem os do Atendimento/OpenCredit, a esta causa.

## Arquitetura da solução

1. Mantém `base`: mesma coorte `COALESCE(sentAt, createdAt)`, filtros e cadeia
   company/campanha/canal/contato/conversa/template/identidade externa.
2. Mantém todos os guards de proveniência, assinatura persistida, snapshot, catálogo
   de botões, conflitos e unicidade de origem.
   No PostgreSQL, a validação e decodificação segura dos JSONs é reutilizada por
   LATERAL com barreira de projeção, sem expandir o mesmo CASE/cast em cada campo.
   O plano de 50.000 mostrou esse custo repetido nas mensagens de origem.
3. Prova de deduplicação por janela da partição canal + ID inbound: MIN=MAX equivale
   a COUNT(DISTINCT)=1. Digest completamente nulo continua inválido; mistura de
   nulo com um único valor não nulo conserva a semântica anterior.
4. Um anchor transitório SQL por destinatário e seus eventos já comprovados passam
   por janelas por destinatário. Isso calcula clicks, textos, última interação e
   último botão sem joins quadráticos entre CTEs nem busca correlacionada por linha.
   O anchor nunca é persistido e não representa mensagem, contato ou evento novo.
5. Somente anchors formam `facts`, contando cada envio uma vez. Eventos filtrados
   recebem os mesmos predicados de status/interação sobre o mesmo rollup, sem
   depender de nova associação por telefone, horário ou nome de template.
6. PostgreSQL calcula as seis projeções do dashboard em um único statement que
   compartilha a cadeia. JSON agrega apenas resultados bounded, não toda a coorte.
   Os seletores e a contagem de textos não atribuídos continuam no mesmo snapshot.
7. SQLite mantém projeções compatíveis com os mesmos cálculos, executadas
   explicitamente em sequência. Não depende de JSONB PostgreSQL.

Limites preservados: 50 logs/grupos/botões, 20 interações recentes, seletores de até
100 e períodos públicos hoje/7d/30d. As queries usam um elemento sentinela adicional
para paginação. CSV continua limitado a 10.000 registros; acima disso recusa o
arquivo completo, sem devolver exportação parcial. Não há cache persistente,
Redis, fila nova, tabela temporária de aplicação, escrita analítica ou N+1 no Node.

As ordenações são mantidas também dentro dos agregados JSON. Datas retornadas por
JSONB são normalizadas para preservar o formato UTC anterior, inclusive `failedAt`.
Nenhuma fórmula, denominador ou regra de leitura oficial foi alterada.

## Consistência, autorização e tempo

- Continua REPEATABLE READ, READ ONLY no PostgreSQL, configurado antes da primeira
  leitura; mantém os parâmetros Prisma existentes de Serializable/maxWait=2 s e
  timeout transacional=20 s. Não houve alteração do isolamento efetivo.
- `statement_timeout=10000ms` permanece local à transação. Nenhuma configuração
  global de PostgreSQL, planner, work_mem ou timeout foi alterada para obter ganho.
- ADMIN da empresa autenticada permanece obrigatório nas APIs; escopo inválido
  continua 404, filtro inválido 400, indisponibilidade 503 e cap de exportação 409.
- Não há lock de escrita introduzido. Teste por barreira mantém a leitura aberta
  enquanto outra conexão confirma leitura, muda estado do destinatário e cria
  opção de campanha; a resposta não mistura snapshots.
- Contatos compartilhados entre campanhas e canais continuam vinculados pela
  identidade exata de cada envio. Interação inferida não vira leitura oficial.
- Interações recentes de um envio antigo não movem esse envio para a coorte atual.
  Período personalizado não é suportado pelo parser público e não foi criado.

## Observabilidade sanitizada

`campaign_analytics_diagnostic` contém somente `event`, `mode`, `outcome`,
`elapsedMs`, e códigos técnicos permitidos quando reconhecidos de forma tipada.

| Outcome | Interpretação |
| --- | --- |
| STATEMENT_TIMEOUT | P2010/57014 e indicação técnica reconhecida de statement timeout |
| QUERY_CANCELED | 57014 sem essa indicação; não presumir a causa do cancelamento |
| TRANSACTION_TIMEOUT | P2028 com padrão técnico reconhecido de transação expirada |
| TRANSACTION_API_ERROR | P2028 genérico; não presumir timeout exclusivamente pelo código |
| CONNECTION_ERROR | Código reconhecido de conexão Prisma |
| LOCK_UNAVAILABLE / TRANSACTION_CONFLICT | Códigos técnicos específicos de lock/deadlock/conflito |
| SLOW_READ | Operação concluída em pelo menos 5 s; limiar apenas de observabilidade |
| EXPORT_LIMIT / SCOPE_NOT_FOUND | Recusa operacional esperada; não confundir com perda de dados |
| QUERY_ERROR / INTERNAL | Falha não classificada com evidência suficiente |

Não emite SQL, parâmetros, corpo de mensagens, CPF, telefone, nome de cliente,
payload, snapshot, credenciais, filtros ou IDs de empresa/contato/campanha.
Mensagens de exceção não são emitidas. Logger best-effort, não aguardado; exceção
síncrona e Promise rejeitada são absorvidas sem mudar resultado ou erro original.
401/403 continuam distinguíveis pelos status das rotas existentes, antes do serviço.
Uma falha de infraestrutura/autenticação anterior à entrada no serviço pode gerar
503 sem esse evento; a ausência dele não prova que a consulta analítica expirou.

## Testes e benchmark

Os resultados finais e artefatos numéricos são apresentados no benchmark desta
entrega. A regressão inclui 108 resultados integrais obtidos do código-base,
normalizando somente IDs sintéticos; os valores, datas, arrays e campos completos
são comparados, não apenas os totais. O fixture guarda apenas digests de dados
sintéticos, sem dados cadastrais ou texto de mensagens.

O teste original de 3.000 permanece sem redução de fixture, aumento de limite,
alteração de assertion ou skip. Há dez repetições adicionais, cada uma em nova
conexão, além de concorrência e exportações simultâneas. Os testes de webhook Meta
assinado, entrega/leitura, deduplicação e autorização existentes continuam ativos.

Benchmarks usam 100/1.000/3.000/5.000/10.000/50.000/100.000 destinatários por empresa
alvo, quatro campanhas e dois canais, contatos compartilhados, estados mistos e
mensagens/interações proporcionais; outra empresa fornece background isolado.
Limites originais permanecem também nos EXPLAIN ANALYZE. Censura por timeout e
cap esperado de CSV são registrados separadamente. P95 com cinco amostras é o
máximo observado, não uma garantia de produção. Heap Node é observacional;
spills/memória de sorts/hashes e buffers PostgreSQL têm evidência própria nos planos.

## Validação local final

Resultados e planos completos: [benchmark por volume](campaign-analytics-stability-benchmark.md).
O dashboard de 100.000 destinatários ainda expirou nas cinco amostras finais;
50.000 concluiu em cinco de cinco. Esse teto permanece aberto, sem elevar timeouts.
Um EXPLAIN de 100.000 concluiu próximo do teto: isso não invalida as falhas das
requisições completas nem demonstra margem segura nesse volume.

| Verificação | Resultado |
| --- | --- |
| Analytics PostgreSQL original, inclusive webhook HMAC, permissões e CSV | 28 PASS |
| Estabilidade PostgreSQL, incluindo 108 resultados integrais e 10 repetições de 3.000 | 10 PASS |
| Analytics SQLite | 4 PASS |
| Unitários de analytics, contatos, normalização, campanhas, entrega, autoridade e intents | 128 PASS |
| Correlação/deduplicação Meta em PostgreSQL dedicado | 30 PASS |
| Envio durável de texto PostgreSQL | 19 PASS |
| Envio durável de mídia PostgreSQL | 36 PASS |
| Mutations compactas PostgreSQL | 43 PASS |
| Entrega/leitura/unread PostgreSQL | 20 PASS |
| Chatbot CLT, webhook assinado e transporte simulado | 23 PASS |
| Chatbot genérico/comercial PostgreSQL | 21 PASS |
| Prisma SQLite e PostgreSQL, TypeScript, ESLint, verify | PASS |
| Build completo, simultâneo ao ensaio controlado de leitura | PASS |
| git diff --check | PASS |

Total local final: 362 testes aprovados. A rodada unitária encontrou um teste
de integração com skip preexistente por ausência de URL dedicada; ele foi então
executado separadamente com guard PostgreSQL ativo (30 PASS, zero skips).
Não foram alterados guards para fazê-lo passar. No preparo inicial do SQLite,
`db push` falhou antes de executar os testes porque o arquivo temporário ainda
não existia. Criar o arquivo vazio explicitamente, como a CI original faz,
permitiu aplicar o schema existente e executar os quatro testes. O client
PostgreSQL foi restaurado após a validação; nenhum schema foi modificado.

Comandos de testes usam Node 20 e `--unhandled-rejections=strict --import tsx`;
integrações usam também `--conditions=react-server --test`. Os arquivos de testes
correspondem às suítes da tabela e às etapas existentes de `.github/workflows/ci.yml`.
Os novos scripts são exclusivamente de ensaio, sem import por código operacional:

```text
node --expose-gc --conditions=react-server --unhandled-rejections=strict --import tsx scripts/benchmark-campaign-analytics.ts
node --conditions=react-server --unhandled-rejections=strict --import tsx scripts/benchmark-campaign-analytics-load.mjs
node --conditions=react-server --unhandled-rejections=strict --import tsx --test src/lib/campaign-analytics-stability-postgres.integration.ts
npm run verify
npx prisma validate --schema prisma/schema.postgres.prisma
npm run build
git diff --check
```

Para reproduzir os scripts, preparar banco local vazio com as migrations reais,
URL loopback com schema public, nome `qevora_analytics_stability_test` ou
`qevora_analytics_benchmark`, AUTH_SECRET sintético e
`CAMPAIGN_ANALYTICS_BENCHMARK=synthetic-only`. Apontar
`CAMPAIGN_ANALYTICS_BASELINE_ROOT` para checkout detached limpo do SHA base;
`CAMPAIGN_ANALYTICS_BENCHMARK_OUTPUT` para arquivo no diretório temporário do SO.
Para o ensaio de build, configurar `CAMPAIGN_ANALYTICS_LOAD_MANIFEST` com esse
arquivo, e `CAMPAIGN_ANALYTICS_LOAD_OUTPUT`/`CAMPAIGN_ANALYTICS_BUILD_LOG` com
arquivos temporários. As fixtures são aditivas; não executar em banco compartilhado.
O ensaio de build mantém worker OFF e bloqueia transporte externo no ambiente local.
O CI preserva todas as etapas anteriores e adiciona a suíte de estabilidade em
banco dedicado; a matriz de benchmark não é tratada como teste obrigatório verde
em volumes que continuam censurados.

## Limitações e rollback

O servidor ainda precisa ler e ordenar a coorte pertinente para produzir contagens
exatas; não se promete memória constante no PostgreSQL. Intermediários e sorts podem
usar arquivos temporários, conforme os planos, distribuição e work_mem existente.
Os DTOs do dashboard são bounded; CSV cresce somente até seu cap explícito.

Planos variam por versão do PostgreSQL, distribuição, estatísticas e carga. A prova
local não substitui observação operacional após eventual publicação autorizada.
Falha retorna indisponibilidade; não se devolvem números parciais como corretos.

Reversão: reverter o commit do PR e publicar pela rotina autorizada separadamente.
Nenhuma migration, índice, credencial, configuração de worker ou dado precisa ser
desfeito. Não executar limpeza, backfill, reenvio ou correção histórica para reverter.
O formato HTTP/CSV é preservado; não há migração coordenada de clientes.

Produção, Railway, disparos reais, Meta real, bancos reais e captação OpenCredit não
foram acionados nesta entrega. Não realizar merge ou deploy como parte desta tarefa.

## Integracao final com o hotfix de midias PR #290

Main incorporada na branch do PR #289: `9d8ef789de483d4696c44a1690f4a125bfb9de86`.
Head de analytics aprovado antes da integracao: `72cdeb0ec6d6d04ff780256027aaea68a472dd0b`.
A incorporacao local nao apresentou conflitos. Nao houve merge do PR na main.

Os 19 arquivos auditados de analytics e os 11 arquivos do hotfix eram conjuntos
disjuntos. A comparacao por hash Git confirmou preservacao integral dos dois
pacotes antes deste acrescimo documental. Nenhum codigo funcional, fixture,
assertion, timeout, workflow, schema ou migration precisou ser corrigido.
O workflow conserva todas as etapas de atendimento e midia da main e a etapa
adicional de equivalencia/estabilidade do PR #289. Os indicadores, CSV e o golden
de 108 resultados continuam exatamente os aprovados, sem regenerar expectativas.

Revalidacao nesta integracao, com Node 24.14.1, Prisma 5.22 e PostgreSQL 18.6
descartavel exclusivo; a CI remota permanece em Linux/Node 20:

| Verificacao local | Resultado |
| --- | --- |
| Analytics PostgreSQL original: indicadores, isolamento, HMAC e CSV | 28 PASS |
| Equivalencia integral, snapshots, CSV e estabilidade | 10 PASS |
| Analytics SQLite em arquivo temporario exclusivo | 4 PASS |
| Analytics, campanhas, intents, historico, contratos compactos e seguranca | 122 PASS |
| Midia duravel, incluindo todo o hardening do PR #290 | 71 PASS |
| Texto duravel | 19 PASS |
| Respostas compactas e compatibilidade legada | 43 PASS |
| Atribuicao operacional, isolamento e concorrencia | 23 PASS |
| Autoridade humana, transferencia e encerramento transacional | 36 PASS |

Total desta rodada: 356 testes aprovados, sem skips ou cancelamentos. As dez
leituras de 3.000 destinatarios, em conexoes independentes, ficaram entre
693 e 923 ms. Sao observacoes deste ambiente, nao um novo benchmark pareado nem
garantia de latencia em producao. O cenario original com milhares tambem passou;
registrou SLOW_READ de 5.389 ms, sem exceder os limites existentes. Sua duracao
total de 10.444 ms inclui o preparo do fixture e nao e tempo de um statement.

A primeira tentativa de preparar o PostgreSQL falhou antes dos testes; apos
confirmacao explicita de prontidao por pg_isready, as 51 migrations existentes
foram aplicadas. Os bancos das suites foram isolados. SQLite foi preparado e
validado separadamente; em seguida o client PostgreSQL foi restaurado. Nenhum
banco compartilhado ou de producao foi utilizado.

A limitacao de 100.000 destinatarios descrita no benchmark permanece aberta.
Nao se repetiu nem se declarou aprovado esse volume nesta integracao. Limites de
statement/transacao, cap de CSV e massas de teste continuam inalterados.

O analytics continua READ ONLY: nao altera recibos, mensagens, atribuicao,
autoridade ou intencoes historicas. As suites de midia confirmam preservacao de
recibos autenticados, UNKNOWN, DISPATCHING, atribuicao valida e rejeicao de
restauracao de autoridade antiga. Nenhum transporte real foi acionado.

Uma reversao futura deve remover apenas o diff analitico do PR #289 na main
vigente, preservando o hotfix #290; nao deve desfazer a incorporacao da main nem
limpar registros, reenviar mensagens ou reativar integracoes. Publicacao da
branch e CI nao autorizam merge do PR, deploy ou operacoes em producao.
