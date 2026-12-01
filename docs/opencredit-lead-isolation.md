# Isolamento da captação OpenCredit

O recebimento de leads não é o acesso comercial ao simulador. Este controle usa
o campo existente `OpenCreditIntegration.passiveInboundEnabled`; não exige migration,
rotação, exclusão ou alteração de credenciais/providerScope. O PR não desativa produção.

## Operação administrativa

Em **Integrações → OpenCredit → Recebimento de leads (inbox passiva)**, um ADMIN
da própria empresa consulta o estado e o impacto antes de confirmar a alteração.

- `GET /api/integrations/opencredit/[id]`: estado e até 20 sessões financeiras
  técnicas vinculadas a handoffs SENT da mesma empresa/integração/scope. `hasMore`
  indica que a lista não é completa. Inclui sessões RUNNING/PENDING/
  WAITING_AUTHORIZATION/UNKNOWN independentemente do prazo e COMPLETED ainda no prazo.
- `PATCH /api/integrations/opencredit/[id]` aceita exclusivamente
  `{ "passiveInboundEnabled": false, "expectedUpdatedAt": "<ISO retornado pelo GET>" }`
  para esse comando. Para reativar, usar `true` e a revisão corrente.
- Requer sessão ADMIN; companyId vem da sessão, nunca do body. Não aceitar corpo
  combinado com flags de materialização, legado, AutoStart ou configuração comercial.
- Concorrência usa updatedAt e comparação dos gates/binding no UPDATE. Uma revisão
  antiga recebe 409. Sem repetição automática após erro ou resposta perdida: reler.
- Ativação exige legado desativado, paused=false, providerScope válido e secret
  existente resolvível. Desativação continua disponível com a chave indisponível.
- Só o flag passivo e updatedAt automático mudam. Materialização/AutoStart podem
  manter seus valores; isso NÃO significa que o worker ou backlog pararam.
- Com o gate desligado, entregas/reentregas passivas recebem 403
  INTEGRATION_UNAVAILABLE antes da persistência. O limitador público permanece ativo.
  A Prospecta pode continuar tentando entregar; não há garantia de replay futuro.

## Sessões financeiras existentes: concluir ou encaminhar antes

A simulação direta usa o acesso comercial próprio. Já workflows financeiros da IA
com handoff OpenCredit SENT continuam sujeitos ao guard que exige os gates passivo
e de materialização ligados. Este PR não relaxa esse guard nem as autorizações.

A lista administrativa é indicativa: pode haver sessões novas após a leitura e
conversas que só iniciarão o workflow financeiro depois. Lista vazia não prova que
todo atendimento histórico está encerrado. Não lê CPF, telefone, nome, mensagens,
protectedFacts, envelope, tokens ou dados bancários das sessões.

Antes do desligamento definitivo:

1. Inventariar sessões técnicas exibidas (se hasMore=true, concluir a revisão completa
   em ferramenta administrativa autorizada, sem inferir que só existem 20).
2. Nas conversas correspondentes, pelo atendimento autorizado, concluir o fluxo
   vigente ou assumir/encaminhar ao humano usando a transição de authority existente.
   Não editar authority, autorização ou workflow diretamente no banco.
3. Resultados UNKNOWN ou operações comerciais em voo precisam de reconciliação
   pelo fluxo comercial existente. Não repetir simulação/createClient para resolver
   uma incerteza. O humano mantém as autorizações exigidas para operações futuras.
4. Confirmar que nenhuma mensagem financeira pendente depende da capability
   anterior. A confirmação do gate não transfere nem cancela sessões automaticamente.

## Sequência de desativação após merge e autorização operacional

1. Registrar snapshot de flags, revisão, fila, leases, budgets, handoffs, operações
   outbound e sessões existentes; não copiar dados sensíveis.
2. Desligar **AutoStart** específico, preservando canal/template/mapping. Isso bloqueia
   novos jobs do inbound e novos templates automáticos desse fluxo.
3. Desligar **somente o worker de materialização**, em operação Railway separadamente
   autorizada. Confirmar runtime OFF e ausência de execução em andamento. A flag é
   global: avaliar outras empresas. Não desligar pré-qualificação, chatbot ou aplicação.
4. Reconciliar leases/dispatches em voo e concluir/encaminhar as sessões acima. Um
   envio já aceito não é desfeito; não repetir UNKNOWN. Não executar recover/expire
   manualmente nem RELEASE/reabrir budget como parte deste procedimento.
5. Desligar materialização pela operação Platform Admin existente e depois desligar
   **Recebimento de leads**. Manter legado enabled=false; PAUSED não substitui isso.
6. Solicitar separadamente à Prospecta encerrar a assinatura lead.assigned pelo
   procedimento oficial. Não revogar credenciais comerciais nem rotacionar HMAC.
7. Revalidar flags, runtime, fila e envios. A recusa de webhooks não apaga o histórico.

## Reversão

Preservar o snapshot. Reativar recebimento com revisão corrente, mesmo secret e
binding, mantendo legado desligado. Reavaliar gates antes de reativar materialização;
uma reserva de rollout não liberada pode impedir a ativação. Não liberar/reabrir
budgets automaticamente. Restaurar AutoStart apenas com revisão/configuração validada
e worker por último, sob autorização e preflight próprios.

A reversão dos flags não reverte o tempo: jobs podem expirar e o claim usa
`job.createdAt >= config.updatedAt`. Alterar AutoStart desloca essa data de corte;
não prometer retomada automática de backlog antigo. Não editar timestamps/leases
para forçar processamento. Reentregas dependem do provider e da idempotência vigente.

## Preservação

Não alterar CommercialAccess, RemoteIdentity, ConsumerAuthorization, catálogo de
bancos, credenciais, simulador CLT, IA geral, chatbot, atendimento ou canais de outras
origens. Não remover histórico. O controle não é uma chave geral de desligamento
de automações e não impede um canário administrativo explicitamente autorizado.
