# Atendimento: respostas compactas de mutations (Correção 10)

Base auditada: `29bfb2c4b635f04827eca8d1bcc8d90027bdca5f` (PR #286).
Nenhuma alteração de schema, migration, regra comercial ou configuração operacional.

## Reprodução e causa

Uma operação de status com 50.000 mensagens sintéticas hidratou 50.000 mensagens,
executou 14 queries e produziu 31.429.353 bytes de JSON. A projeção demorou
2.891,97 ms e a serialização 252,14 ms; delta observado de heap: 245.939.656 bytes.
O custo vinha de `conversationInclude.messages`, com citações, dentro das queries
de retorno. O frontend preservar sua timeline não eliminava esse trabalho no servidor.
O teste foi local, com PostgreSQL descartável; não representa latência de produção.

## Inventário dos consumidores

O inventário considera imports diretos, wrappers e o histórico aninhado em Contact.
`ConversationRow` existe em `src/app/page.tsx` e em
`src/app/components/conversations/types.ts`. Os consumidores visuais são o estado
de seleção/listagem, handlers do Atendimento, filtros, cartões, painel de detalhes,
seleção para CLT e os componentes `ConversationList`/`ConversationCard`. Nenhum deles
deve usar uma mutation como substituto da fonte paginada do histórico.

| Operação / endpoint | Produtor ou serviço | Antes / compatibilidade | Caminho compacto |
| --- | --- | --- | --- |
| POST conversations/:id/messages (envio e reconcile) | manual-text-delivery; ramo de registro inbound existente | Conversation completo | metadata + delivery + identidade da Message concluída |
| POST channels/:id/messages | manual-text-delivery | Conversation completo | mesmo contrato; conversação validada pelo receipt |
| POST conversations/:id/messages/media (envio e reconcile) | manual-media-delivery | Conversation completo | metadata + receipt de mídia + identidade da Message |
| POST conversations/:id/messages/template | whatsapp-template.service / saveOutboundMessage | Conversation completo | metadata; transporte/template inalterado |
| POST conversations/:id/tags e DELETE tags/:tagId | queries transacionais da rota | Conversation completo | metadata com tags atualizadas |
| PATCH assign, unassign, transfer | lead-assignment | Conversation completo | metadata; capacidade/autoridade/permissões preservadas |
| PATCH conversations/:id | conversation-status.service | Conversation completo | metadata; OPEN/PENDING/BOT/SOLD/RESOLVED seguem o contrato protegido |
| POST conversations | ciclo de vida e maybeAutoAssignConversation | Conversation completo, tanto reuso quanto criação | metadata, inclusive quando a conversa realmente está vazia |
| PATCH conversations/:id/ai-mode | updateConversationAiMode | Conversation completo | metadata; alteração do modo não muda geração ou envio de IA |
| PATCH contacts/:id no Atendimento | contacts / mapContact | últimas três conversas, cada uma com histórico completo | contact-mutation.v1; sem conversations/proposals |
| POST conversations/:id/read | conversation-read.service / rota de leitura | legado completo | já possui X-Qevora-Read-Ack: compact-v1; preservado, sem novo protocolo |
| GET conversations | conversation-list.service / mapConversationListItem | já paginado e sem histórico | inalterado |
| GET conversations/:id?history=none | conversationMetadataInclude / mapConversation | já declara message-history.v1 separado | inalterado |
| GET conversations/:id sem history=none | conversationInclude / mapConversation | histórico completo para cliente legado | preservado, não é mutation |
| GET conversations/:id/messages | message-history.service / mapConversationMessage | cursores e projeções bounded de mensagens/citações | inalterado; fonte da timeline e sincronização posterior |
| POST conversations/:id/ai | contexto bounded / sugestões | resposta de sugestão, não mutation de ConversationRow | inalterado |
| POST channels/simulate (ferramenta administrativa) | processInboundMessage | Conversation completo | legado; simulador não faz parte do envio real do Atendimento |
| Webhooks WhatsApp / processInboundMessage | inbound-message / mapConversation | DTO interno completo em criação, replay e retorno | preservado; mudar o contexto do webhook/automação exigiria outro escopo |
| loadAiContext / generateAiSuggestion / runAiAttendant | ai-attendant.service | contexto e retorno internos completos em caminhos legados | preservado; não truncar contexto da IA nesta correção |
| saveOutboundMessage automático / whatsapp-media.service | serviços de transporte internos | retorno legado por default | parâmetro opt-in somente no caller HTTP negociado; demais callers inalterados |
| GET/POST contacts; GET/DELETE contacts/:id; import e export | contactInclude / mapContact | conversas/históricos aninhados legados | preservados para seus consumidores; somente PATCH ganhou negociação |
| tasks, notes, financial summary, bootstrap/admin, notificações | DTOs próprios | respostas técnicas ou específicas, sem mapConversation completo | inalterados |

Referências de projeção: `src/lib/conversations.ts`, `contacts.ts`,
`conversation-message-projection.ts`, `conversation-list.service.ts`,
`message-history.service.ts`. O include legado NÃO foi truncado globalmente.
Os dois testes `authority-text-shadow*.test.ts` mantêm suas asserções e apenas
reconhecem a nova dependência de serialização e Headers nos mocks explícitos.

## Protocolo e projeção SQL

O cliente solicita `X-Qevora-Mutation: compact-v1`. Sem header, a forma legada
continua sendo retornada. Versão desconhecida (inclusive header composto) recebe
400 `MUTATION_VERSION_UNSUPPORTED` antes de qualquer efeito da mutation.
As respostas negociadas usam `Cache-Control: no-store` e `Vary: X-Qevora-Mutation`.

```json
{
  "mutation": {
    "version": "conversation-mutation.v1",
    "kind": "metadata_snapshot",
    "history": "not_included",
    "conversation": { "id": "synthetic-conversation", "status": "OPEN" }
  },
  "delivery": { "intentId": "synthetic-intention", "state": "COMPLETED", "canRetry": false },
  "message": { "id": "manual-text:synthetic-ledger", "conversationId": "synthetic-conversation" }
}
```

O fragmento acima abrevia os metadados obrigatórios. O contrato completo e sua
validação runtime estão em `attendance-mutation-contract.ts`: status, canal,
timestamps, responsável público, tags, resumo/configuração de IA já públicos,
contadores/sequência de leitura e contato público. Fingerprints, tokens, dados do
ledger, credenciais de usuários/canais e metadados privados não entram na projeção.
Os dados cadastrais necessários ao operador continuam sujeitos às permissões
existentes; compacto não significa resposta anonimizada.

`conversationMutationInclude` seleciona apenas as relações públicas de contato,
responsável e tags. Não seleciona Message nem replyTo. `contactMutationInclude`
exclui tanto conversas quanto propostas. O contador do middleware Prisma dos testes
mede mensagens efetivamente hidratadas pelo ORM, não apenas o JSON final.
Há um adapter interno com `messages: []` para reutilizar o mapper; esse array NÃO é
enviado no protocolo compacto. O wire declara explicitamente `history=not_included`.
O mesmo vale para uma conversa realmente vazia: a mutation nunca é prova de histórico vazio.

Contato utiliza envelope `contactMutation` com `contact-mutation.v1`,
`kind=metadata_snapshot`, `history=not_included` e metadados planos. A UI preserva
conversas/propostas já existentes em seu cache, sem inventar arrays vazios.

## Envio durável, autoridade e concorrência

Texto e mídia mantêm intenção, fingerprint, reserva, confirmação externa, transação,
reconciliação e estados incertos. Só se altera a projeção final. A identidade da
Message compacta só é retornada depois da conclusão persistida. Resultado UNKNOWN
continua não confirmado; erro de contrato NÃO dispara uma nova mutation nem envio.
Nenhum timeout de serviço, lease, retry ou guard de autoridade foi ampliado/removido.

`AttendanceMutationClient` faz exatamente uma chamada, aceita a resposta legada de
um servidor antigo na mesma chamada e valida o novo envelope. Escopo por empresa e
usuário, signals existentes e validação do conversationId isolam respostas tardias.
Uma sequência local de requisições e `updatedAt` rejeitam snapshots antigos; leituras
de lista/detalhe e edição de contato invalidam mutations anteriores. O mapa de
correlação é limitado a 2.048 entradas; uma entrada removida falha de forma fechada.
Descartar um snapshot pede a reconciliação GET já coalescida, nunca outro POST.

O merge preserva mensagens, lastMessage e evidência de leitura mais recente.
A timeline continua pertencendo ao controller paginado, com seus cursores,
409/410, drafts, anexos, citações, intenções e memoização existentes. As respostas
de metadata não fornecem mensagens para substituir esse controller.

Não há nova revisão global no banco: a proteção de ordem é local por sessão e usa
os timestamps/sequência existentes. Atualizações simultâneas em outros operadores
continuam dependendo das leituras de reconciliação e dos mecanismos realtime atuais.
Não se promete linearizabilidade distribuída nem entrega externa exatamente uma vez.

## Validação e limitações

- 43 testes PostgreSQL autenticados: contratos legado/compacto, versão desconhecida,
  texto direto/conversa, mídia, templates, tags, assign/unassign/transfer, status,
  criação vazia, modo IA, edição de contato, ADMIN/SUPERVISOR/AGENT, isolamento,
  sessão revogada, ausência de hidratação, replay/reconcile entre versões,
  falha após aceite, UNKNOWN e barreiras de concorrência.
- 12 testes unitários do novo contrato/cliente: validação, privacidade, fallback sem
  reenvio, fetch nativo, snapshots fora de ordem, escopo, timeline e cache bounded.
- Navegador real local: desktop/mobile com servidor compacto e legado, quatro
  cenários PASS. Paginação anterior bloqueada por barreira durante envio de mídia,
  reconciliação sem reenvio, texto, realtime, rascunho, close/reopen e resposta tardia.
  As APIs e transporte são sintéticos; no mobile, ações de status são acionadas pelo
  controle DOM existente. Não é uma auditoria de navegação visual de todos os menus.
- Scripts: `scripts/test-attendance-compact-browser.mjs`,
  `scripts/benchmark-attendance-mutations.ts` e harness PostgreSQL restrito a loopback
  e banco descartável de nome fixo. Não são importados pelo código operacional.

Os resultados e métricas estão em [benchmark](attendance-compact-mutations-benchmark.md).
CI roda os testes novos de contrato e PostgreSQL além dos dois jobs completos existentes.
Os cenários de envio usam transporte Meta simulado, sem mensagens ou credenciais reais.

### Comandos e resultados locais

Node 20; `--unhandled-rejections=strict` nos testes Node. Banco sempre descartável;
credenciais sintéticas, e transporte externo bloqueado/substituído nos ensaios.

| Comando / arquivo de teste | Resultado |
| --- | --- |
| `node --import tsx --test src/lib/attendance-mutation.test.ts` | 12 PASS |
| Conjunto unitário final (contrato, timeline, cursores, intenções, status/read-state, shadow, contatos e referências) | 82/83 PASS; 1 falha preexistente, detalhada abaixo |
| `node --conditions=react-server --import tsx --test src/lib/attendance-mutation-postgres.integration.ts` | 43 PASS |
| `manual-text-delivery-postgres.integration.ts` | 19 PASS |
| `manual-media-delivery-postgres.integration.ts` | 36 PASS |
| `chatbot-clt-runtime-postgres.integration.ts` | 23 PASS |
| `chatbot-generic-commercial-postgres.integration.ts` | 21 PASS |
| `automatic-ai-dispatch-postgres.integration.ts` | 19 PASS |
| `conversation-status-postgres.integration.ts` | 12 PASS |
| `authority-text-shadow-postgres.integration.test.ts` | 1 PASS |
| `node scripts/test-attendance-compact-browser.mjs` com servidor local e mocks | 4 cenários PASS |
| `npm run verify` (Prisma SQLite, TypeScript e ESLint) | PASS |
| `npx prisma validate --schema prisma/schema.postgres.prisma` | PASS |
| `npm run build` | PASS |
| `git diff --check` | PASS |

O conjunto unitário final usa: `attendance-mutation.test.ts`,
`attendance-hardening.test.ts`, `attendance-message-history.test.ts`,
`message-history-cursor.test.ts`, `AttendanceTimeline.test.ts`,
`manual-text-intent-client.test.ts`, `manual-media-intent-client.test.ts`,
`conversation-status-contract.test.ts`, `conversation-read-state.test.ts`,
`authority-text-shadow.test.ts`, `authority-text-shadow-reader.test.ts`,
`contacts.test.ts` e `contact-reference-validation.test.ts`.

Falha preexistente confirmada: `contacts.test.ts`, teste
`lookup alternativo ambiguo nao escolhe silenciosamente`, espera `null` mas obtém
o contato com `normalizedPhone` correspondente. O mesmo teste foi executado com
`contacts.ts` extraído do commit-base, no mesmo Node/ambiente: 6 PASS / 1 FAIL,
com a mesma asserção. O patch não altera esse lookup nem sua regra de precedência;
não se enfraqueceu o teste nem se ampliou o escopo para corrigi-lo.

A primeira execução local do teste shadow falhou por inexistência do template
descartável `qevora_shadow_test`. Após criar esse template a partir do banco sintético
e aplicar a migration existente, o ensaio passou sem mudar timeout ou código.
Seis testes antigos de Ogg/stdin também falharam no `opusdec` Windows utilizado;
a mesma limitação foi reproduzida na base. A suíte de conversão por arquivos passou
com o binário configurado; CI Linux utiliza os binários próprios já previstos.

## Atualização, riscos e reversão

1. Homologar o PR e verificar ambos os jobs. Nenhuma migração ou alteração de env.
2. Publicação futura segue o procedimento habitual autorizado separadamente.
   Clientes antigos recebem legado; novos solicitam compacto. Cliente novo contra
   servidor antigo aceita o legado sem repetir o envio.
3. Reversão: reverter o commit do PR e publicar pela rotina normal. Nenhuma limpeza
   de ledger, mensagem, intenção, contato ou histórico. Preservar resultados incertos
   para reconciliação; não reenviar para testar compatibilidade.

Riscos remanescentes: os consumidores legados listados ainda podem carregar histórico
completo; contatos com muitas tags e metadados grandes continuam produzindo resposta
proporcional a esses metadados; a sincronização GET posterior mantém seu custo próprio.
Não há virtualização nova, correção de analytics ou alteração visual neste PR.
