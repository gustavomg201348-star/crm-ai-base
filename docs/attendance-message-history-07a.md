# Atendimento 07A: backend de histórico paginado

## Diagnóstico e alcance

Base: `11f0fa4ab22d3539273d35f539f3394421679ea6` (Correção 06, PR #282).
A lista de conversas já possui cursor próprio; o ACK de leitura já tem contrato
compacto. Nenhum desses mecanismos pagina o histórico de mensagens.
O detalhe legado e vários consumidores internos usam `conversationInclude`
completo. Esse contrato permanece completo, sem `take` global ou truncamento.
A extração do mapper conserva o mesmo DTO de mensagem para os dois contratos.
O PATCH deixa de hidratar o histórico na consulta inicial de permissão; mantém
sua resposta final e serviço transacional de autoridade existentes.

Não há mudança de frontend, layout, polling, envio, leitura, IA, chatbot ou
flags. O benefício no carregamento do Atendimento depende da adoção na 07B.

## Contrato para 07B

Todas as operações exigem a sessão atual e ACL existente. Respostas do novo
endpoint são `Cache-Control: no-store`. Cursor é assinado por HMAC-SHA256,
separado por domínio, vinculado a empresa, operador, role, conversa, canal e
limite. Não é criptografia nem substitui autorização. Expira em uma hora.

`GET /api/conversations/:id/messages/history?limit=50` retorna:

```json
{
  "version": "message-history.v1",
  "conversationId": "synthetic-conversation",
  "mode": "history",
  "messages": [],
  "page": {
    "limit": 50,
    "hasMore": false,
    "nextBeforeCursor": null,
    "nextAfterCursor": null,
    "syncCursor": "<opaque-signed-cursor>"
  }
}
```

O exemplo representa uma conversa vazia. Com histórico, a primeira página
contém as últimas 50 mensagens, em ordem crescente `(createdAt,id)`.
`limit` inteiro de 1 a 100; default 50, fixo entre páginas da mesma sessão.
`before=<nextBeforeCursor>&limit=50` carrega mensagens anteriores, também em
ordem cronológica. `hasMore` indica mais páginas **na direção solicitada**.
Não há OFFSET nem consulta por mensagem individual em loop.

`after=<syncCursor>&limit=50` consulta inserções recentes. Se houver mais de
50, drenar `nextAfterCursor` até `hasMore=false`. Durante o dreno,
`syncCursor=null`; só publicar o novo sync cursor após a última página.
Cada dreno congela seu teto; novas mensagens posteriores ficam para o próximo.
O sync cursor deve ser mantido separado do cursor de histórico antigo.

Status/readAt de mensagens já carregadas não são inserções. Para atualizá-los:
`GET .../history?ids=id1&ids=id2` (1 a 100 IDs distintos, sem limit/before/after).
Retorna `mode=refresh`, mesmas mensagens em ordem cronológica, sem avançar
cursores. IDs fora da conversa não são lidos; faltantes retornam 404.

`GET /api/conversations/:id?history=none` é opt-in de metadados: preserva os
campos do detalhe, com `messages=[]`, `lastMessage=null` e
`messageHistory={version:"message-history.v1",href:".../messages/history"}`.
A 07B deve obter as mensagens pelo novo endpoint e não interpretar esse vazio
explícito como ausência de histórico. GET sem parâmetro segue completo.

Erros: 400 parâmetros/cursor inválidos, 401 sessão ausente, 403 atribuição
incompatível, 404 conversa/IDs/binding não acessível, 409 `HISTORY_CHANGED`,
410 `HISTORY_CURSOR_EXPIRED`, 503 `HISTORY_UNAVAILABLE`. Erros técnicos não
expõem mensagem Prisma, SQL, stack ou conteúdo. Parâmetros desconhecidos,
repetidos ou misturados são rejeitados no novo endpoint.

## Consistência e limites do snapshot

Cada requisição PostgreSQL usa REPEATABLE READ + READ ONLY, maxWait 2s,
timeout transacional 8s e statement_timeout 5s. Não trava writers de Message.
Congela teto `(createdAt,id)` e contagem do intervalo até esse teto no cursor.
Inserções acima do teto não perturbam páginas antigas. Inserções retroativas
no intervalo congelado invalidam o cursor com 409 em vez de omissão silenciosa.
Não é um snapshot PostgreSQL mantido entre requisições.

O custo de validação é uma contagem indexada **O(N)** por página, e duas
contagens em um novo dreno incremental não vazio. A projeção/hidratação é
limitada, mas não se promete custo total constante. Isso evita introduzir um
sequenciador global de todas as gravações neste PR.

A garantia usa o comportamento atual: Message.id/createdAt imutáveis e sem
exclusão física normal do histórico. Substituições por SQL com exclusão e
reinserção que preservem a contagem ou movimentação de timestamps não são
detectáveis por esse fingerprint; exigiriam outro contrato e estão fora do
escopo. Updates legítimos de status/readAt não invalidam o cursor.

Na 07B: deduplicar por ID; preservar a ordem retornada pelo servidor; juntar
páginas sem descartar as já carregadas; reiniciar o snapshot em 409/410 sem
reenviar mensagens ou perder o rascunho/intenção durável do atendente. Uma nova
inserção retroativa durante o reinício pode exigir novo reinício. Não fazer
retry infinito. Não mudar os históricos usados pela IA/chatbot.

## Integridade, isolamento e custo de consultas

Uma consulta verifica company pelo Contact e binding de Channel; ACL de agente
é reaplicada em todas as páginas. Até `limit+1` chaves são buscadas e até limit
DTOs hidratados por projeção. Citações usam uma consulta adicional em lote,
sempre na mesma conversa, mesmo fora da página. Referências estrangeiras nunca
hidratam conteúdo externo. Snapshots de preview existentes mantêm sua semântica.
Corpos necessários ao histórico continuam disponíveis ao operador autorizado;
snapshots internos completos e credenciais não são selecionados pelo endpoint.
Texto/mídia/template/botões/status/readAt/senderType mantêm o DTO legado.
O modelo atual não registra uma identidade de operador por mensagem além de
senderType; este PR preserva o que existe, sem inventar autoria histórica.

## Índice e reversão

O ensaio com 50 mil timestamps iguais e busca profunda mostrou, antes do índice,
Seq Scan + top-N sort (50 mil linhas examinadas, 168,329ms, 863 shared hits).
Com `(conversationId,createdAt,id)`: Index Only Scan backward, 51 linhas,
0,411ms, 1 hit + 4 reads, zero heap fetch. É um EXPLAIN isolado sintético,
não um SLA. O índice anterior `(conversationId,createdAt)` não foi removido.
Planos antes/depois: [evidência sintética](benchmarks/attendance-message-history-index-evidence.json).

Migration aditiva: `20261209120000_message_history_order`,
`CREATE INDEX CONCURRENTLY`. Aplicada apenas nos bancos descartáveis; não foi
aplicada em produção por esta execução. Deve rodar sem wrapper BEGIN/COMMIT.
O build concorrente reduz bloqueio de escritores, mas consome I/O/CPU/espaço.
Interrupção pode deixar índice inválido: inspecionar pg_index e seguir o
procedimento operacional de remoção/recriação antes de tentar novamente.

Rollback: reverter o commit e manter o índice aditivo (inofensivo para os
contratos legados), ou remover exclusivamente esse índice com DROP INDEX
CONCURRENTLY em operação separada aprovada. Não há DML de histórico ou backfill.

## Validação e benchmark

Resultados e comandos reproduzíveis são registrados no relatório de benchmark
ao lado deste contrato. O benchmark tem guarda de banco descartável nomeado,
apenas loopback, dataset sintético e nenhuma chamada a provedores. A CI inclui
cursores unitários, paginação real PostgreSQL e compatibilidade SQLite.
