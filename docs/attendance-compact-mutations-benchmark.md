# Benchmark local — mutations compactas do Atendimento

Base: 29bfb2c4b635f04827eca8d1bcc8d90027bdca5f. Transporte Meta simulado. PostgreSQL descartável local, UTC; Node 20.

350 amostras, todas HTTP 200: sete operações × cinco volumes × dois formatos × cinco amostras após um warm-up. Ordem legado/compacto alternada, mesmo fixture por volume, GC explícito, sem build ou testes concorrentes nesta rodada. Cada rodada usa operador sintético distinto para respeitar quotas sem limpar buckets ou mudar limites. O fixture cresce por um número bounded de mensagens de envio durante a coleta; os números efetivos hidratados estão abaixo.

P95 de cinco amostras é o máximo observado, sem pretensão de caracterizar produção. Heap é delta observado antes do parse JSON, sensível a GC; não é RSS nem pico absoluto. Contagem de SQL usa eventos Prisma e hidratação usa middleware, cujo overhead faz parte da medida. Tempo HTTP inclui mutation e geração/leitura do corpo, sem servidor TCP. Não é medição de latência de rede ou de provedor.

A projeção isolada consulta o registro novamente para medir SQL/mapping/serialização independentemente da mutation. A sincronização posterior usa getMessageHistory bounded em 50 mensagens e inclui seu próprio custo; não está embutida no HTTP da mutation. Não se subtrai artificialmente projeção de mutation porque são execuções separadas.

## Operações completas

Todas as colunas com dois valores usam legado / compacto. HTTP mostra mediana/P95 por formato, em ms. Bytes, SQL, hidratação, serialização e heap são medianas. Serialização é a medida da projeção isolada. Todos os quantis, ranges e 350 registros numéricos estão em [evidência JSON](evidence/attendance-compact-mutations.json).

| Histórico | Operação | HTTP legado ms med/P95 | HTTP compacto ms med/P95 | Bytes L/C | SQL L/C | Messages L/C | Serialização ms L/C | Heap MiB L/C |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | text_send | 88.58/105.44 | 95.73/114.85 | 77179 / 1490 | 68 / 67 | 122 / 0 | 1.14 / 0.34 | 2.82 / 1.94 |
| 100 | text_reconcile | 42.19/47.75 | 36.00/44.02 | 77179 / 1490 | 35 / 34 | 122 / 0 | 1.21 / 0.34 | 1.95 / 0.99 |
| 100 | media_send | 111.48/121.93 | 114.64/218.58 | 78116 / 1400 | 95 / 94 | 124 / 0 | 1.12 / 0.34 | 3.80 / 2.92 |
| 100 | media_reconcile | 42.35/46.22 | 34.28/40.58 | 78116 / 1400 | 34 / 33 | 124 / 0 | 1.25 / 0.35 | 2.12 / 1.21 |
| 100 | tags | 22.13/23.36 | 14.42/15.72 | 77993 / 1174 | 15 / 14 | 124 / 0 | 1.18 / 0.31 | 1.40 / 0.45 |
| 100 | transfer | 29.03/58.36 | 24.32/26.82 | 77993 / 1174 | 18 / 17 | 124 / 0 | 1.28 / 0.31 | 1.50 / 0.66 |
| 100 | status | 27.99/31.10 | 20.10/25.32 | 77996 / 1177 | 19 / 18 | 124 / 0 | 1.19 / 0.33 | 1.69 / 0.63 |
| 1000 | text_send | 132.55/148.22 | 80.08/205.75 | 667579 / 1490 | 68 / 67 | 1022 / 0 | 9.80 / 0.32 | 9.34 / 1.80 |
| 1000 | text_reconcile | 88.93/100.69 | 33.88/36.44 | 667579 / 1490 | 35 / 34 | 1022 / 0 | 8.51 / 0.32 | 8.47 / 0.95 |
| 1000 | media_send | 169.49/278.87 | 123.21/176.64 | 668516 / 1400 | 95 / 94 | 1024 / 0 | 9.29 / 0.32 | 10.28 / 2.78 |
| 1000 | media_reconcile | 90.30/101.92 | 46.33/255.25 | 668516 / 1400 | 34 / 33 | 1024 / 0 | 9.01 / 0.33 | 8.66 / 1.09 |
| 1000 | tags | 71.03/77.80 | 15.37/15.67 | 668393 / 1174 | 15 / 14 | 1024 / 0 | 9.51 / 0.34 | 7.98 / 0.42 |
| 1000 | transfer | 74.90/994.83 | 21.68/935.07 | 668393 / 1174 | 18 / 17 | 1024 / 0 | 9.30 / 0.33 | 8.07 / 0.52 |
| 1000 | status | 77.82/127.05 | 18.88/25.82 | 668396 / 1177 | 19 / 18 | 1024 / 0 | 10.29 / 0.35 | 8.15 / 0.60 |
| 5000 | text_send | 356.59/858.93 | 69.45/323.52 | 3299579 / 1490 | 68 / 67 | 5022 / 0 | 41.85 / 0.33 | 30.82 / 1.86 |
| 5000 | text_reconcile | 393.55/950.24 | 313.46/388.18 | 3299579 / 1490 | 35 / 34 | 5022 / 0 | 43.74 / 0.34 | 30.63 / 1.03 |
| 5000 | media_send | 913.07/1332.09 | 433.44/496.16 | 3300516 / 1400 | 95 / 94 | 5024 / 0 | 41.93 / 0.31 | 31.17 / 2.70 |
| 5000 | media_reconcile | 659.01/1242.02 | 420.15/654.41 | 3300516 / 1400 | 34 / 33 | 5024 / 0 | 42.06 / 0.32 | 30.67 / 1.20 |
| 5000 | tags | 281.44/384.35 | 13.23/13.65 | 3300393 / 1174 | 15 / 14 | 5024 / 0 | 48.51 / 0.28 | 30.50 / 0.43 |
| 5000 | transfer | 357.81/882.89 | 330.32/453.21 | 3300393 / 1174 | 18 / 17 | 5024 / 0 | 46.07 / 0.27 | 30.57 / 0.52 |
| 5000 | status | 300.81/628.78 | 27.93/610.80 | 3300396 / 1177 | 19 / 18 | 5024 / 0 | 43.93 / 0.27 | 30.56 / 0.58 |
| 10000 | text_send | 1038.87/1222.55 | 69.74/398.90 | 6589579 / 1490 | 68 / 67 | 10022 / 0 | 85.63 / 0.34 | 58.46 / 1.78 |
| 10000 | text_reconcile | 715.16/1001.01 | 36.08/216.00 | 6589579 / 1490 | 35 / 34 | 10022 / 0 | 90.64 / 0.32 | 58.24 / 0.94 |
| 10000 | media_send | 916.57/1063.07 | 166.83/3187.32 | 6590516 / 1400 | 95 / 94 | 10024 / 0 | 82.09 / 0.30 | 58.73 / 2.77 |
| 10000 | media_reconcile | 651.50/897.38 | 67.04/1514.35 | 6590516 / 1400 | 34 / 33 | 10024 / 0 | 84.03 / 0.33 | 58.45 / 1.16 |
| 10000 | tags | 540.76/656.82 | 15.58/43.14 | 6590393 / 1174 | 15 / 14 | 10024 / 0 | 103.63 / 0.26 | 58.33 / 0.56 |
| 10000 | transfer | 744.11/1262.02 | 88.83/651.03 | 6590393 / 1174 | 18 / 17 | 10024 / 0 | 87.11 / 0.30 | 58.23 / 0.52 |
| 10000 | status | 699.19/896.11 | 75.20/594.53 | 6590396 / 1177 | 19 / 18 | 10024 / 0 | 90.98 / 0.28 | 58.20 / 0.66 |
| 50000 | text_send | 2868.28/3138.25 | 93.83/464.90 | 32989579 / 1490 | 68 / 67 | 50022 / 0 | 430.89 / 0.31 | 31.20 / 1.98 |
| 50000 | text_reconcile | 3236.42/4161.02 | 448.58/1044.78 | 32989579 / 1490 | 35 / 34 | 50022 / 0 | 415.03 / 0.31 | 31.14 / 0.95 |
| 50000 | media_send | 2908.19/3686.55 | 228.99/722.91 | 32990516 / 1400 | 95 / 95 | 50024 / 0 | 419.23 / 0.26 | 31.02 / 2.69 |
| 50000 | media_reconcile | 3093.72/3483.17 | 121.32/1520.36 | 32990516 / 1400 | 34 / 33 | 50024 / 0 | 429.39 / 0.26 | 31.19 / 1.08 |
| 50000 | tags | 2681.85/2789.82 | 18.34/20.18 | 32990393 / 1174 | 15 / 14 | 50024 / 0 | 445.47 / 0.27 | 85.79 / 0.41 |
| 50000 | transfer | 2961.03/3059.27 | 272.15/571.04 | 32990393 / 1174 | 18 / 17 | 50024 / 0 | 428.90 / 0.32 | 31.19 / 0.52 |
| 50000 | status | 2999.61/3274.33 | 71.21/245.15 | 32990396 / 1177 | 19 / 18 | 50024 / 0 | 437.14 / 0.26 | 31.12 / 0.58 |

## Custos separados

Medianas, em ms; SQL e hidratação da sincronização paginada também registrados.

| Histórico | Operação | Query da projeção L/C | Mapping L/C | Serialização L/C | Sync paginada L/C | SQL sync L/C | Messages sync L/C |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | text_send | 11.19 / 4.84 | 0.16 / 0.08 | 1.14 / 0.34 | 15.41 / 14.00 | 10.00 / 10.00 | 50.00 / 50.00 |
| 100 | text_reconcile | 10.47 / 4.77 | 0.16 / 0.08 | 1.21 / 0.34 | 12.70 / 12.47 | 10.00 / 10.00 | 50.00 / 50.00 |
| 100 | media_send | 11.34 / 4.38 | 0.17 / 0.08 | 1.12 / 0.34 | 12.39 / 13.17 | 10.00 / 10.00 | 50.00 / 50.00 |
| 100 | media_reconcile | 11.06 / 4.49 | 0.18 / 0.09 | 1.25 / 0.35 | 14.23 / 11.87 | 10.00 / 10.00 | 50.00 / 50.00 |
| 100 | tags | 10.79 / 4.71 | 0.22 / 0.09 | 1.18 / 0.31 | 13.43 / 13.37 | 10.00 / 10.00 | 50.00 / 50.00 |
| 100 | transfer | 11.36 / 4.71 | 0.17 / 0.09 | 1.28 / 0.31 | 13.03 / 13.88 | 10.00 / 10.00 | 50.00 / 50.00 |
| 100 | status | 11.69 / 4.65 | 0.17 / 0.09 | 1.19 / 0.33 | 13.24 / 15.04 | 10.00 / 10.00 | 50.00 / 50.00 |
| 1000 | text_send | 49.78 / 4.70 | 0.76 / 0.08 | 9.80 / 0.32 | 13.57 / 13.90 | 10.00 / 10.00 | 50.00 / 50.00 |
| 1000 | text_reconcile | 48.44 / 4.70 | 0.71 / 0.08 | 8.51 / 0.32 | 13.31 / 12.43 | 10.00 / 10.00 | 50.00 / 50.00 |
| 1000 | media_send | 48.44 / 4.83 | 0.70 / 0.08 | 9.29 / 0.32 | 14.93 / 15.18 | 10.00 / 10.00 | 50.00 / 50.00 |
| 1000 | media_reconcile | 51.18 / 4.33 | 1.63 / 0.09 | 9.01 / 0.33 | 14.77 / 14.14 | 10.00 / 10.00 | 50.00 / 50.00 |
| 1000 | tags | 49.48 / 4.07 | 0.71 / 0.08 | 9.51 / 0.34 | 16.40 / 12.78 | 10.00 / 10.00 | 50.00 / 50.00 |
| 1000 | transfer | 46.71 / 4.38 | 0.73 / 0.08 | 9.30 / 0.33 | 12.75 / 13.34 | 10.00 / 10.00 | 50.00 / 50.00 |
| 1000 | status | 48.16 / 5.01 | 0.70 / 0.08 | 10.29 / 0.35 | 13.13 / 13.41 | 10.00 / 10.00 | 50.00 / 50.00 |
| 5000 | text_send | 219.48 / 5.45 | 6.57 / 0.09 | 41.85 / 0.33 | 14.88 / 16.69 | 10.00 / 10.00 | 50.00 / 50.00 |
| 5000 | text_reconcile | 233.69 / 4.24 | 2.94 / 0.07 | 43.74 / 0.34 | 16.44 / 15.00 | 10.00 / 10.00 | 50.00 / 50.00 |
| 5000 | media_send | 218.15 / 4.58 | 2.97 / 0.08 | 41.93 / 0.31 | 15.23 / 15.89 | 10.00 / 10.00 | 50.00 / 50.00 |
| 5000 | media_reconcile | 228.23 / 4.75 | 3.45 / 0.07 | 42.06 / 0.32 | 18.18 / 14.72 | 10.00 / 10.00 | 50.00 / 50.00 |
| 5000 | tags | 223.36 / 4.22 | 4.03 / 0.07 | 48.51 / 0.28 | 15.23 / 14.19 | 10.00 / 10.00 | 50.00 / 50.00 |
| 5000 | transfer | 223.83 / 4.71 | 2.93 / 0.07 | 46.07 / 0.27 | 16.21 / 15.78 | 10.00 / 10.00 | 50.00 / 50.00 |
| 5000 | status | 217.25 / 4.97 | 3.36 / 0.07 | 43.93 / 0.27 | 17.41 / 14.74 | 10.00 / 10.00 | 50.00 / 50.00 |
| 10000 | text_send | 462.08 / 4.52 | 6.02 / 0.07 | 85.63 / 0.34 | 30.45 / 18.99 | 10.00 / 10.00 | 50.00 / 50.00 |
| 10000 | text_reconcile | 479.28 / 4.45 | 6.50 / 0.08 | 90.64 / 0.32 | 16.55 / 19.78 | 10.00 / 10.00 | 50.00 / 50.00 |
| 10000 | media_send | 485.16 / 4.41 | 5.82 / 0.07 | 82.09 / 0.30 | 15.13 / 17.12 | 10.00 / 10.00 | 50.00 / 50.00 |
| 10000 | media_reconcile | 445.37 / 4.35 | 6.67 / 0.07 | 84.03 / 0.33 | 16.00 / 15.99 | 10.00 / 10.00 | 50.00 / 50.00 |
| 10000 | tags | 487.66 / 4.15 | 6.54 / 0.07 | 103.63 / 0.26 | 21.95 / 16.03 | 10.00 / 10.00 | 50.00 / 50.00 |
| 10000 | transfer | 442.08 / 5.37 | 6.03 / 0.07 | 87.11 / 0.30 | 16.20 / 17.68 | 10.00 / 10.00 | 50.00 / 50.00 |
| 10000 | status | 437.66 / 5.55 | 5.69 / 0.07 | 90.98 / 0.28 | 15.71 / 14.75 | 10.00 / 10.00 | 50.00 / 50.00 |
| 50000 | text_send | 2162.18 / 4.80 | 33.87 / 0.08 | 430.89 / 0.31 | 27.33 / 23.37 | 10.00 / 10.00 | 50.00 / 50.00 |
| 50000 | text_reconcile | 2168.07 / 4.56 | 32.98 / 0.07 | 415.03 / 0.31 | 20.84 / 20.55 | 10.00 / 10.00 | 50.00 / 50.00 |
| 50000 | media_send | 2318.55 / 4.48 | 32.50 / 0.07 | 419.23 / 0.26 | 34.26 / 31.86 | 10.00 / 10.00 | 50.00 / 50.00 |
| 50000 | media_reconcile | 2213.78 / 4.49 | 33.10 / 0.07 | 429.39 / 0.26 | 33.49 / 32.61 | 10.00 / 10.00 | 50.00 / 50.00 |
| 50000 | tags | 2140.13 / 4.88 | 35.12 / 0.07 | 445.47 / 0.27 | 40.60 / 32.88 | 10.00 / 10.00 | 50.00 / 50.00 |
| 50000 | transfer | 2232.80 / 4.69 | 32.77 / 0.07 | 428.90 / 0.32 | 32.18 / 34.24 | 10.00 / 10.00 | 50.00 / 50.00 |
| 50000 | status | 2280.79 / 4.62 | 35.06 / 0.07 | 437.14 / 0.26 | 33.07 / 31.14 | 10.00 / 10.00 | 50.00 / 50.00 |

## Evidência e limitações

- Hidratação histórica nas 175 mutations compactas: zero. O mesmo ocorre nas projeções compactas isoladas.
- Corpo compacto observado: 1174–1490 bytes; tamanho depende dos metadados e receipt, não do histórico.
- Corpo legado máximo observado: 32996124 bytes.
- Sync posterior: no máximo 50 mensagens; é um custo independente e não foi eliminado.
- Uma rodada preliminar executada junto de build parou num HTTP 503 legado em text_reconcile/50.000. Não houve novo envio na reconciliação. A causa específica do 503 sob aquela concorrência não foi comprovada. Essa rodada não foi misturada aos quantis controlados; é uma limitação registrada, não um resultado descartado silenciosamente. Nenhum timeout foi aumentado para obter o resultado final.
- Antes do patch, a reprodução independente com updateConversationStatus e 50.000 mensagens retornou 31.429.353 bytes e hidratou 50.000 mensagens. O default legado preservado permite a comparação A/B no mesmo código, evitando mudar banco, máquina e implementação da operação entre amostras.

## Reprodução

Usar somente banco descartável local qevora_compact_mutation_test, migrations existentes aplicadas, credenciais sintéticas e bloqueio de rede externa. O harness recusa outro host/banco e substitui o transporte Meta por resposta sintética.

```text
QEVORA_COMPACT_BENCHMARK=synthetic-only
QEVORA_COMPACT_BENCHMARK_OUTPUT=<arquivo dentro do diretório temporário do SO>
node --expose-gc --conditions=react-server --import tsx scripts/benchmark-attendance-mutations.ts
```

DATABASE_URL deve apontar para esse banco local e AUTH_SECRET começar com synthetic-. Nunca reutilizar env, dados ou credenciais de produção. O benchmark é opt-in, não roda durante o build ou no servidor.
