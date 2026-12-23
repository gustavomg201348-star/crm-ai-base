# Histórico contínuo — evidências da etapa 02C

Os separadores identificam mudanças de atendimento entre as mensagens carregadas. As datas mostradas são das mensagens; não é inferida data de encerramento. A posição dos separadores é recalculada quando páginas anteriores chegam, sem adicionar linhas ao banco.

## Benchmark sintético

PostgreSQL descartável em `127.0.0.1`, quatro atendimentos por contato, dados sintéticos, limite de 50 mensagens por página. São medianas de cinco amostras após uma de aquecimento, medindo Prisma, construção do DTO e serialização em processo, sem rede HTTP. A `origin/main` de comparação era `1f5d623e4b6384496d1bd45c9a9683dcb454c982`.

| Mensagens totais | Inicial main / branch (ms) | Página anterior main / branch (ms) | Resposta inicial branch (bytes) | Sincronização após nova mensagem (ms) |
| ---: | ---: | ---: | ---: | ---: |
| 1.000 | 11,92 / 14,70 | 12,19 / 13,39 | 25.830 | 12,35 |
| 10.000 | 11,79 / 19,85 | 12,61 / 17,37 | 25.832 | 15,44 |
| 50.000 | 12,97 / 49,21 | 13,35 / 37,60 | 25.832 | 46,51 |

A main consulta somente o atendimento atual; a branch consulta também os anteriores, portanto o volume lógico comparado é diferente. A página anterior medida foi a primeira após a mais recente, sem medir uma navegação profunda até o limite de outro atendimento. Ambos retornaram até 50 mensagens e usaram 10 consultas na leitura inicial. Para a branch, os deltas medianos amostrados de heap foram 834.352, 752.704 e 748.552 bytes, respectivamente; RSS foi zero nas três amostras. Isso é uma amostragem após GC, não pico de memória. A sincronização após inserir uma mensagem sintética devolveu exatamente essa mensagem em ambos os caminhos.

Os planos `EXPLAIN (ANALYZE, BUFFERS)` da consulta de página e da contagem, bem como o plano da main, estão no [JSON completo](evidence/conversation-history-02c/history-02c-benchmark.json). Na branch, a consulta da página levou 0,648 / 3,977 / 19,963 ms e a contagem 0,469 / 2,633 / 14,601 ms para os três volumes. A contagem cresce com o histórico e merece acompanhamento; estas medições locais não são um limite de desempenho nem uma previsão de produção.

## Renderização visual sintética

As imagens abaixo renderizam isoladamente o componente real da timeline, com CSS do projeto, dados fictícios e mídias simuladas em localhost. Não são capturas de uma sessão autenticada nem comprovam interação real com a Meta.

- Desktop: [antes](evidence/conversation-history-02c/history-before-desktop.png), [depois](evidence/conversation-history-02c/history-after-desktop.png) e [transição para o atual](evidence/conversation-history-02c/history-after-desktop-bottom.png).
- Mobile: [antes](evidence/conversation-history-02c/history-before-mobile.png), [depois](evidence/conversation-history-02c/history-after-mobile.png) e [transição para o atual](evidence/conversation-history-02c/history-after-mobile-bottom.png).

As imagens comparam o componente anterior da etapa 02B com o componente desta etapa. O aviso do Next.js sobre `images.localPatterns` para URLs locais com query string permanece uma limitação para uma futura atualização ao Next.js 16.

## Retornos simultâneos

Em PostgreSQL descartável, duas mensagens inbound sintéticas foram sincronizadas após ambas encontrarem que não havia atendimento ativo para o mesmo contato e canal. Uma operação concluiu, a outra recebeu `P2002`, e permaneceu um único atendimento ativo. `conversation-lifecycle.service.ts` e `inbound-message.ts` são idênticos à main auditada. A experiência da reentrega posterior não foi comprovada por esse ensaio; uma falha na tentativa deve ser acompanhada separadamente, sem assumir perda nem recuperação da mensagem. Este PR não altera a criação de atendimentos nem o processamento do webhook.
