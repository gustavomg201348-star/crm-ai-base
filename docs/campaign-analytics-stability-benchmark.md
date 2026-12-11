# Benchmark local do analytics de campanhas

Base: `25064aeb2057dd114c07604ebc20d6a76f618614`. Node 20.20.2, PostgreSQL 17.10 local descartável, timezone UTC; agrupamento do produto America/Sao_Paulo. CI usa seu PostgreSQL configurado, sem alteração de versão neste patch.

## Método

Sete volumes, dois modos e duas versões: 140 amostras, cinco por combinação, e 28 warm-ups separados. Ordem alternada; mesma fixture por par, quatro campanhas, dois canais, contatos compartilhados e outra empresa isolada. Estatísticas ANALYZE locais antes de cada volume, sem mudança de parâmetros do planner. Todas as migrações existentes aplicadas. Limites originais: statement 10s, transação 20s, maxWait 2s.

Fixtures do benchmark constroem diretamente evidências sintéticas persistidas para repetir uma distribuição fixa; não são uma prova independente da autenticação. O webhook HMAC real com transporte simulado é exercitado pela suíte PostgreSQL original.

Latências abaixo são somente de conclusões bem-sucedidas. P95 com cinco observações é o máximo; timeouts não são tratados como conclusões. EXPORT_LIMIT é recusa esperada acima de 10.000 linhas, separada de falha. Todos os pares que concluíram foram comparados por digest do resultado integral, preservando campos, valores, datas e ordenação; apenas IDs técnicos aleatórios da fixture são normalizados.

## Matriz completa

| N | Modo | Versão | OK/5 | Timeout | Cap CSV | Mediana ms | P95 ms | Máx ms | Mediana tx ms | Queries OK | Corpo OK bytes (máx) | Heap delta OK bytes (máx) |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 100 | dashboard | baseline | 5/5 | 0 | 0 | 168 | 199 | 199 | 167 | 15 | 68,650 | 2,011,664 |
| 100 | dashboard | patch | 5/5 | 0 | 0 | 44 | 45 | 45 | 43 | 10 | 68,650 | 1,707,704 |
| 100 | export | baseline | 5/5 | 0 | 0 | 32 | 36 | 36 | 31 | 6 | 19,164 | 2,400,984 |
| 100 | export | patch | 5/5 | 0 | 0 | 31 | 34 | 34 | 30 | 6 | 19,164 | 2,438,416 |
| 1000 | dashboard | baseline | 5/5 | 0 | 0 | 1,639 | 1,687 | 1,687 | 1,638 | 15 | 70,501 | 1,633,688 |
| 1000 | dashboard | patch | 5/5 | 0 | 0 | 94 | 100 | 100 | 93 | 10/11 | 70,501 | 1,200,536 |
| 1000 | export | baseline | 5/5 | 0 | 0 | 372 | 444 | 444 | 364 | 6 | 190,479 | 15,529,136 |
| 1000 | export | patch | 5/5 | 0 | 0 | 121 | 130 | 130 | 115 | 6 | 190,479 | 15,538,288 |
| 3000 | dashboard | baseline | 5/5 | 0 | 0 | 10,625 | 10,941 | 10,941 | 10,624 | 15/16 | 70,550 | 1,529,832 |
| 3000 | dashboard | patch | 5/5 | 0 | 0 | 216 | 229 | 229 | 215 | 10 | 70,550 | 1,414,896 |
| 3000 | export | baseline | 5/5 | 0 | 0 | 2,283 | 2,329 | 2,329 | 2,268 | 6 | 571,811 | 22,159,904 |
| 3000 | export | patch | 5/5 | 0 | 0 | 329 | 338 | 338 | 312 | 6/7 | 571,811 | 20,054,152 |
| 5000 | dashboard | baseline | 0/5 | 5 | 0 | — | — | — | — | — | — | — |
| 5000 | dashboard | patch | 5/5 | 0 | 0 | 366 | 534 | 534 | 364 | 10/11 | 70,660 | 1,653,424 |
| 5000 | export | baseline | 5/5 | 0 | 0 | 6,833 | 7,353 | 7,353 | 6,797 | 6 | 954,223 | 31,896,560 |
| 5000 | export | patch | 5/5 | 0 | 0 | 596 | 643 | 643 | 568 | 7/6 | 954,223 | 28,218,616 |
| 10000 | dashboard | baseline | 0/5 | 5 | 0 | — | — | — | — | — | — | — |
| 10000 | dashboard | patch | 5/5 | 0 | 0 | 1,033 | 1,249 | 1,249 | 1,032 | 10/11 | 71,015 | 1,627,408 |
| 10000 | export | baseline | 0/5 | 5 | 0 | — | — | — | — | — | — | — |
| 10000 | export | patch | 5/5 | 0 | 0 | 1,308 | 1,793 | 1,793 | 1,255 | 6/7 | 1,912,629 | 44,837,400 |
| 50000 | dashboard | baseline | 0/5 | 5 | 0 | — | — | — | — | — | — | — |
| 50000 | dashboard | patch | 5/5 | 0 | 0 | 4,317 | 4,672 | 4,672 | 4,316 | 11 | 71,094 | 1,416,832 |
| 50000 | export | baseline | 0/5 | 5 | 0 | — | — | — | — | — | — | — |
| 50000 | export | patch | 0/5 | 0 | 5 | — | — | — | — | — | — | — |
| 100000 | dashboard | baseline | 0/5 | 5 | 0 | — | — | — | — | — | — | — |
| 100000 | dashboard | patch | 0/5 | 5 | 0 | — | — | — | — | — | — | — |
| 100000 | export | baseline | 0/5 | 5 | 0 | — | — | — | — | — | — | — |
| 100000 | export | patch | 0/5 | 2 | 3 | — | — | — | — | — | — | — |

`Corpo` usa bytes do JSON para dashboard e `csvBytes` para CSV (BOM, delimitador e escape iguais à rota). A medição genérica `bytes` do wrapper do export não é o corpo CSV. Heap é variação do processo Node, sensível ao GC; não é pico nem limite de memória. Nenhum dado de produção foi utilizado.

## Limite remanescente

A otimização estabiliza o cenário original e amplia a margem observada, mas NÃO garante coortes arbitrárias. Em 100.000 destinatários, dashboard sofreu 5/5 statement timeouts; CSV apresentou tanto cap esperado como timeout antes de conseguir retornar o cap. Nenhum limite foi aumentado. Recomenda-se avaliar agregação adicional em PR futuro somente com novas evidências, mantendo a coorte e fórmulas.

## Artefatos

- [140 amostras, 28 warm-ups e 45 planos completos](evidence/campaign-analytics-benchmark.json).
- [Resumo numérico derivado](evidence/campaign-analytics-benchmark-summary.json).
- [Diagnóstico e arquitetura](campaign-analytics-stability.md).

EXPLAIN ANALYZE BUFFERS foi executado no mesmo banco descartável e nos limites originais. Planos censurados são somente estimados (`analyzed=false`); não se apresentam estimativas como linhas/tempo efetivos. O artefato contém Planning Time, Execution Time, estimativas, linhas reais, loops, tipos de scan/join/sort, memória e buffers/spills quando disponíveis.

## Planos antes/depois

A tabela usa o plano principal completo por execução. Buffers do nó raiz não são somados com filhos (evita contagem duplicada). `visitas` soma linhas × loops por nó: trabalho observado, não registros únicos. Memórias de sort/hash são locais aos nós e não representam pico total.

| N | Versão/projeção | Planning ms | Execution ms | Shared hit/read | Temp read/write | Visitas de nós | Maior loops | Nós de sort/hash (KB máx) |
|---:|---|---:|---:|---|---|---:|---:|---:|
| 100 | base total | 35.28 | 11.871 | 2240/0 | 0/0 | 8214 | 100 | 47 |
| 100 | base logs | 7.505 | 11.893 | 2240/0 | 0/0 | 8290 | 100 | 110 |
| 1000 | base total | 7.605 | 273.026 | 23093/0 | 0/0 | 318783 | 1000 | 248 |
| 1000 | base logs | 6.92 | 271.465 | 23093/0 | 0/0 | 318322 | 1000 | 248 |
| 3000 | base total | 6.345 | 1552.048 | 71078/0 | 0/0 | 824863 | 3000 | 696 |
| 3000 | base logs | 6.478 | 1853.811 | 71078/0 | 0/0 | 822868 | 3000 | 696 |
| 100 | patch dashboard | 11.938 | 16.344 | 2278/0 | 0/0 | 8114 | 200 | 125 |
| 1000 | patch dashboard | 10.724 | 74.694 | 23948/0 | 0/0 | 38394 | 1000 | 820 |
| 3000 | patch dashboard | 11.268 | 193.566 | 76016/0 | 0/0 | 116378 | 3000 | 2417 |
| 5000 | patch dashboard | 10.558 | 328.792 | 138685/0 | 2031/1257 | 193791 | 5000 | 4027 |
| 10000 | patch dashboard | 12.011 | 1363.1 | 317663/0 | 5025/3476 | 387298 | 10000 | 7664 |
| 50000 | patch dashboard | 11.129 | 5903.71 | 1402112/0 | 33124/25357 | 1879459 | 50000 | 38672 |
| 100000 | patch dashboard | 11.349 | 9691.645 | 2973840/36839 | 76060/60499 | 3893634 | 100000 | 77520 |

A base executava seis projeções independentes; os planos `total` e `logs` mostram duas delas, não o custo total da requisição. O patch compartilha um grafo para as seis. Os planos pontuais da base foram coletados antes da matriz final; a comparação pareada de latência usa exclusivamente a matriz final. Arquivos temporários/spill continuam possíveis em grandes coortes.

## Carga real de build

Build local completo aprovado (exit 0). Três clientes independentes, duas empresas, cinco rodadas por versão, ordem alternada; 30/30 consultas passaram. Todas começaram e terminaram enquanto o processo do build estava ativo. Isso comprova concorrência com o build, não saturação uniforme em todas as fases nem equivalência de hardware com CI.

| Versão | OK | Mediana ms | P95 ms | Máx ms | Mediana transação ms |
|---|---:|---:|---:|---:|---:|
| baseline | 15/15 | 15127 | 16348 | 16348 | 15126 |
| patch | 15/15 | 309 | 494 | 494 | 308 |

[30 amostras sob build](evidence/campaign-analytics-build-load.json). Heap sob concorrência é global ao processo, não atribuível a cada consulta. Nenhuma segunda execução de CI foi usada para mascarar resultados.

## Dez repetições independentes do cenário original

Tempos individuais (ms): 324.13, 330.59, 294.46, 787.13, 595.15, 459.09, 326.24, 299.01, 287.27, 326.43. Mediana 326.24 ms; P95/máximo 787.13 ms. Todos mantêm selected=3000, sent=3000, read=1000, logs=50 e paginação. Cada repetição abre e fecha seu próprio PrismaClient. Esta rodada final coexistiu com regressões isoladas; não foi misturada às amostras quietas da matriz.

[Repetições](evidence/campaign-analytics-3000-repetitions.json) e [ambiente/prova de serialização](evidence/campaign-analytics-environment.json).
