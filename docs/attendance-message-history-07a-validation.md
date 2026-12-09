# 07A — evidências locais e reprodução

## Ambiente e método

Windows x64, Node 20, PostgreSQL 17.10. Cluster criado exclusivamente em
diretório temporário desta tarefa, loopback 127.0.0.1:55432; nenhum banco
de produção ou PostgreSQL nativo na porta padrão foi consultado.
As 50 migrations foram aplicadas em bancos descartáveis. Transporte externo
foi bloqueado para testes e build; transportes de webhook/envio são simulados.

Benchmark: `scripts/benchmark-message-history.ts`, banco permitido somente
`qevora_history_benchmark` com credencial sintética conhecida e opt-in explícito.
Vinte amostras, duas de aquecimento, ordem dos dois métodos alternada.
Cada caso é outra conversa/Contact, respeitando o índice parcial que impede
duas conversas abertas do mesmo contato/canal. Texto sintético de 200 caracteres
e dez mensagens por timestamp. Sem mídia binária nem citações no benchmark;
estes contratos são validados funcionalmente em PostgreSQL.

Comando (usar apenas uma URL local sintética que passe a guarda do script):

```sh
MESSAGE_HISTORY_BENCHMARK=1 DATABASE_URL='<disposable-loopback-url>' AUTH_SECRET='<synthetic-only>' \
  node --expose-gc --conditions=react-server --import tsx scripts/benchmark-message-history.ts
```

As variáveis devem ser adaptadas à sintaxe do terminal local. Prisma Client
deve ter sido gerado com `prisma/schema.postgres.prisma` e a cadeia aplicada
**somente** ao banco descartável nomeado. O script cria apenas dados sintéticos;
não é um script de diagnóstico para produção.

Baseline equivale à consulta autorizada de detalhe legado + mapper + JSON.
Novo equivale ao serviço de histórico + DTO + JSON (primeira página, 50).
Não mede HTTP/TLS/autenticação/renderização do navegador; não é ensaio de carga
nem previsão de latência Railway. Consultas contadas incluem controles
transacionais; linhas hidratadas e linhas do count são distinguidas.
Memória é delta amostrado heap/RSS depois de GC, não pico nem limite de memória.
Allocator pode reter páginas e produzir RSS zero/negativo. Há outros dados
sintéticos de rodadas anteriores no mesmo banco; cada caso tem escopo próprio.

## Benchmark final medido

Medições em ms; JSON em bytes. Planos completos e métricas não arredondadas:
[`benchmarks/attendance-message-history-07a.json`](benchmarks/attendance-message-history-07a.json).
O banco tinha 198.500 mensagens sintéticas no total; cada linha abaixo usa
exclusivamente sua conversa. Timezone do servidor: America/Sao_Paulo; os
boundaries usam cast timestamp sem timezone, preservando o contrato Prisma.
Esta rodada ocorreu sem outras suites/build concorrentes desta tarefa.
Uma rodada anterior interrompida pela reinicialização das sessões do ambiente
foi descartada; não se usou arquivo parcial como evidência.

| Mensagens | Legado mediana / p95 | Página mediana / p95 | JSON legado | JSON página |
|---:|---:|---:|---:|---:|
| 100 | 8,596 / 9,321 | 10,246 / 11,843 | 57.739 | 29.327 |
| 1.000 | 45,320 / 47,081 | 10,709 / 12,097 | 564.440 | 29.330 |
| 5.000 | 215,284 / 225,018 | 11,705 / 13,539 | 2.816.440 | 29.330 |
| 10.000 | 434,782 / 515,934 | 12,663 / 13,834 | 5.631.441 | 29.332 |
| 50.000 | 3.216,844 / 5.167,748 | 23,040 / 98,085 | 28.151.441 | 29.332 |

Consultas por operação medidas: legado 5, página 9 (inclui controles de
transação). Não houve redução do número de round trips. Legado hidrata N
Message completos; página hidrata 50 DTOs, seleciona até 51 chaves e examina N
entradas no count. Sem citação, não há query de quotes; com citações é mais
uma consulta em lote, com até limit referências distintas (máximo 100).

| Mensagens | Heap delta mediano legado / página (bytes) | RSS delta mediano legado / página (bytes) |
|---:|---:|---:|
| 100 | 907.480 / 894.360 | 0 / 20.480 |
| 1.000 | 6.622.872 / 751.472 | 1.748.992 / -1.593.344 |
| 5.000 | 14.294.016 / 943.248 | 7.299.072 / -8.273.920 |
| 10.000 | 49.189.632 / 935.648 | 31.801.344 / -35.229.696 |
| 50.000 | 238.966.248 / 922.392 | 185.651.200 / -90.386.432 |

Esses deltas amostrados não isolam as alocações nativas do Prisma nem constituem
pico de memória. RSS negativo significa liberação/retenção do allocator entre
operações; não significa consumo negativo. O baseline e a página rodam no mesmo
processo, alternados. Ganhos em payload/hidratação são medidos; capacidade em
produção, carga concorrente e melhoria de renderização são ainda não medidos.
Em 100 mensagens a paginação foi mais lenta: segurança do snapshot tem overhead.

EXPLAIN ANALYZE, caso 50 mil: página Index Only Scan Backward no índice novo,
51 entradas, zero heap fetches, 5 shared hits, execução 0,079ms. Count Index
Only Scan no mesmo índice, **50 mil entradas**, zero heap fetches, 718 hits,
11,430ms. Esses tempos são consultas individuais, distintos das distribuições
end-to-end acima. O baseline de SELECT completo também está no JSON; o número
de linhas materializadas não foi estimado a partir do payload.

## Resultados de testes

Comandos Node usam `--unhandled-rejections=strict --import tsx`; integrações
server-only também `--conditions=react-server`, e suites compartilhadas
`--test-concurrency=1`. Flags/URLs de cada teste apontam exclusivamente seus
bancos descartáveis locais com guardas ativadas.

| Verificação | Resultado local |
|---|---|
| Cursores + histórico real PostgreSQL | 14 PASS |
| Histórico SQLite + componente ConversationList | 4 PASS |
| npm run verify (Prisma SQLite, TypeScript, ESLint) | PASS |
| Prisma validate --schema prisma/schema.postgres.prisma | PASS |
| npm run build (Next.js + bundle do worker, execução final isolada) | PASS |
| git diff --check | PASS |
| Estados de conversa, disponibilidade e lista PostgreSQL | 35 PASS |
| Encerramento/autoridade e fencing da IA PostgreSQL | 31 PASS |
| Entrega/leitura/unread PostgreSQL | 20 PASS |
| Envio manual durável PostgreSQL, repetição isolada | 19 PASS |
| Chatbot genérico comercial PostgreSQL | 21 PASS |
| Chatbot CLT runtime PostgreSQL | 23 PASS |
| Suíte unitária ampliada, 22 arquivos | 346 PASS / 3 falhas preexistentes |

As dez verificações PostgreSQL de histórico exercitam o GET autenticado,
REPEATABLE READ com barreira determinística, rollback de snapshot por inserção
retroativa, páginas com timestamps iguais, dreno incremental, quotes fora da
página, ausência de leitura de quote estrangeira, roles/tenants/canal, limites
e erros sanitizados. O histórico legado com 150 mensagens continua completo;
leitura/refresh não alteram unreadCount, lastReadAt ou Message.readAt.

Três testes estáticos de `ai-attendant.service.test.ts` falham no patch **e**
na árvore imutável da base `11f0fa4a`, extraída separadamente via git archive:

- `frontend separa trigger de replyToMessageId, preserva replyingTo e nao envia automaticamente`;
- `frontend conserva envio humano e exige confirmacao antes de substituir composer`;
- `fluxo automatico legado permanece separado do endpoint manual`.

São expectativas regex sobre fontes de IA/composer não alteradas neste PR.
A reprodução na base executou os três casos: 3 FAIL / 96 SKIP. Não foram
alterados testes nem frontend para escondê-los.

Na primeira rodada concorrente de regressões houve um `MESSAGE_ACCEPTED_PENDING`
no teste de reconciliação manual simultânea após aceite, sem novo envio.
A repetição isolada passou 19/19 e a base sem índice novo também passou 19/19.
Isso é uma instabilidade observada, não prova de origem preexistente nem de
regressão; nenhum ajuste fora do escopo foi realizado. A CI remota é reportada
separadamente, sem reclassificar essa ocorrência como sucesso da primeira rodada.

Um defeito inicial da barreira do novo teste e dois usos de iteração incompatíveis
com o target TypeScript foram corrigidos antes da rodada de 14 PASS. A fixture
SQLite também foi corrigida para fornecer o name obrigatório antes dos 4 PASS.

## Limitações e reversão

O endpoint legado mantém custo integral até 07B; nenhuma melhoria do frontend
foi implicitamente ativada. Count indexado é O(N); hidratação limitada não
significa que o banco examinou só 51 entradas. Cursor não é snapshot durável:
inserção retroativa gera 409 e reinício explícito, conforme contrato principal.
Plano profundo com timestamp empatado justifica o índice; plano/tempo isolado
não comprova o mesmo ganho em todas as distribuições ou sob carga.

Reverter o commit restaura o backend anterior; o índice aditivo pode permanecer.
Removê-lo exige operação aprovada separada e DROP INDEX CONCURRENTLY, sem DML.
Não houve produção, Railway, chamadas reais a provedores, envio real, merge
ou deploy nesta execução.
