# Envio manual durável de mídias — Correção 09

## Problema e escopo

Na base `baf434a94465b008a6727cb8f9813963d59bb31b`, a contraprova da auditoria reproduziu dois aceites simulados ao repetir `sendConversationMedia` após falha em `Message.create`, sem registro de sucesso no histórico. A rota HTTP agora usa `createManualMediaDelivery`; o helper legado permanece para compatibilidade, mas não é chamado pela rota manual. Texto, templates, campanhas e regras comerciais não mudam.

## Identidade, armazenamento e estados

UUID por intenção, separado do UUID de texto. Fingerprint SHA-256 vincula operador, conversa, canal/destino, bytes originais, tamanho, nome, MIME, flag de gravação, legenda e citação. Uma intenção repetida com conteúdo diferente é recusada; intenções distintas podem enviar os mesmos bytes. O navegador mantém apenas o UUID em sessionStorage, separado por empresa/operador/conversa. Arquivos e gravações ficam somente em memória; ao perder a sessão/página, é necessário selecionar novamente o mesmo arquivo para uma tentativa comprovadamente anterior ao envio.

Migration aditiva `20261210120000_manual_media_send_intent` cria um ledger separado. Não contém binários, backfill ou limpeza. FKs compostas preservam empresa/operador/canal/contact; trigger valida conversa, vínculo da mensagem, imutabilidade e transições. Nenhuma migration de produção foi executada nesta implementação.

| Estado | Significado | Ação segura |
| --- | --- | --- |
| PREPARED | Identidade persistida; sem despacho | Tentativa explícita com o mesmo arquivo |
| UPLOADING | Preparação/upload reservados | Verificar; repetir upload explicitamente somente após lease vencido |
| UPLOADED | Upload confirmado localmente | Reutilizar ID antes do despacho, sujeito às revalidações |
| DISPATCHING | Fence persistido antes da chamada externa | Não reenviar; verificar recibo |
| UNKNOWN | Houve possibilidade de envio, sem recibo confiável | Não reenviar; intervenção humana |
| ACCEPTED | Recibo confiável persistido | Completar histórico sem transporte |
| COMPLETED | Histórico e atividade confirmados atomicamente | Replay retorna resultado; nenhum novo envio |

Lease de upload: 180s. Upload possui timeout de 30s; despacho, 15s. Reutilização local de upload: até 15 minutos, política conservadora de cache, não garantia de validade da Meta. Repetir upload explicitamente pode deixar upload órfão, mas não entrega uma mensagem por si só. Depois do fence de despacho, não há reutilização para reenviar automaticamente.

## Autoridade e concorrência

CAS persistido concede upload e despacho a um único solicitante. O caminho nativo reutiliza `withCltHumanSend` e `OutboundOperation` com chave estável por tentativa. Um hook opcional verifica a intenção antes de o helper adotar/retomar autoridade humana; os consumidores existentes continuam inalterados.

Imediatamente antes da chamada Meta, transação Serializable sem retry de transporte bloqueia a conversa e revalida operador, sessão, atribuição, encerramento, destino, canal e geração de autoridade. O callback de autenticação usa o mesmo transaction client e ignora o cache inicial de sessão. A chamada externa é iniciada sob os locks; a espera da resposta ocorre fora da transação. Transferência/encerramento que vencerem a disputa impedem novo despacho. Requisições já iniciadas no provedor não são canceláveis retroativamente com garantia.

Reconciliação serializa pelo ledger e cria uma única Message por intenção. Não zera unreadCount, não reabre conversa encerrada e não substitui responsável posterior. Um recibo SENT do OutboundOperation pode recuperar a perda do recibo local. UNKNOWN não é promovido a sucesso por suposição. Não há buscas externas, scheduler ou reenvio automático.

## Interface e recuperação

O layout permanece. Enviando, falha anterior ao despacho e aguardando confirmação usam o aviso existente no Atendimento. “Verificar mídia sem reenviar” faz POST reconcileOnly sem arquivo e sem transporte. Sucesso só limpa o anexo após resposta HTTP de sucesso com intenção e conversa correspondentes. A seleção de outro arquivo não é limpa por resposta antiga. Troca de conversa/empresa/sessão aborta e descarta respostas tardias.

Uma nova intenção após resultado incerto exige confirmação explícita do operador e pode duplicar uma entrega já aceita; o ledger anterior não é apagado. Não tratar essa opção como retry seguro. Após recarga, o UUID permite verificar; o binário não é restaurado nem persistido no navegador.

## Validação reproduzível

Ambiente sintético, Node 20, PostgreSQL descartável, sem credenciais reais. Nunca apontar os comandos abaixo a produção.

```sh
node --conditions=react-server --unhandled-rejections=strict --import tsx --test src/lib/manual-media-delivery-postgres.integration.ts
node --unhandled-rejections=strict --import tsx --test src/lib/manual-media-intent-client.test.ts src/lib/manual-text-intent-client.test.ts
npm run verify
npx prisma validate --schema prisma/schema.postgres.prisma
npm run build
git diff --check
```

A suíte PostgreSQL exige `127.0.0.1/qevora_manual_media_test` migrado e injeta prepare/upload/send simulados. Cobre todas as categorias, aceite seguido de falha, duas conexões, reconciliação concorrente, rejeição de mutação do ledger, perda de recibo, revogação real da sessão HTTP, fechamento nativo, abort e processos filhos encerrados durante upload/despacho.

`scripts/test-manual-media-browser.mjs` exercita o build real local em 1440×900 e 390×844, interceptando todas as APIs e bloqueando origens externas. Requer Playwright e Chrome locais. Com servidor sintético em `127.0.0.1:3108`, definir `QEVORA_BROWSER_URL=http://127.0.0.1:3108`, `QEVORA_SYNTHETIC_BROWSER=1`, `QEVORA_HISTORY_VARIANT=paginated`, `QEVORA_PLAYWRIGHT_PATH` para o diretório do pacote Playwright e `QEVORA_BROWSER_OUTPUT` para um diretório temporário. Opcional `QEVORA_BROWSER_EXECUTABLE` indica Chromium. Executar `node scripts/test-manual-media-browser.mjs`. Não usa perfil autenticado. A prova de troca de conversa dispara a seleção existente por evento DOM, inclusive quando a lista está oculta no mobile; não é uma auditoria geral de navegação mobile.

CI mantém ambos os jobs obrigatórios e adiciona a suíte PostgreSQL de mídia em banco dedicado e os testes de intenção no Verify. Não altera limites ou timeouts das suítes existentes.

Resultados locais: 130 testes PostgreSQL aprovados (mídia 36, texto 19, chatbot CLT 23, chatbot comercial genérico 21, prioridade humana/IA 19 e encerramento 12). Provas de navegador desktop/mobile aprovadas. Prisma, TypeScript e lint aprovados.

Limitação da ferramenta local: o `opusdec` Windows temporário retorna `Failed to open '-'` para stdin. Seis contraprovas de `ogg-opus-integrity.test.ts` falharam igualmente na base preservada e no patch; não são consideradas aprovadas localmente. O job Verify Linux instala `opus-tools` e executa a suíte independente completa, sem modificar as asserções. Uma rodada local sem `OPUSDEC_PATH` também falhou no setup de conversão; deve-se fornecer o caminho explicitamente em cada sessão de terminal.

## Limites, retenção e reversão

- Não há exactly-once absoluto no transporte Meta. Sem recibo confiável, conserva-se a ambiguidade e não se reenvia a mesma intenção.
- Upload órfão ou cache invalidado exigem tentativa explícita anterior ao despacho; não há limpeza automática nesta etapa.
- Se todos os registros de recibo falharem após aceite, inclusive o ledger nativo, não há reconciliação automática segura. Encaminhar para revisão humana, sem novo envio.
- Status de entrega que chegar antes da criação tardia da Message continua sujeito ao caminho de status existente; esta correção não introduz um journal de status nem altera analytics.
- O ledger contém metadados sensíveis (nome de arquivo, legenda e citação); aplica os acessos existentes e não imprime conteúdo em logs. Mantê-lo junto ao histórico para recuperação. Não foi criada política automática de expurgo; retenção/remoção futura requer política aprovada que preserve fences de idempotência.
- A resposta de sucesso mantém o DTO existente. Otimização de mutations compactas e virtualização ficam fora do escopo.
- Rollback preferencial é roll-forward. Antes de reverter código, interromper novos envios manuais de mídia e reconciliar intenções em voo; não voltar ao caminho legado inseguro com pendências. A tabela aditiva deve permanecer, sem DROP ou perda de registros. Reverter a migration destrutivamente não é autorizado por este procedimento.

Nenhuma alteração de produção, Railway, captação OpenCredit ou envio real é necessária para os ensaios.
