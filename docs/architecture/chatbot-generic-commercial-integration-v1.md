# Chatbot visual — integração comercial controlada 07C

## Admissão

A admissão reutiliza o webhook HMAC, o evento durável de entrada e a correlação Meta. A captura técnica no envio de template vincula a mensagem original à operação CAMPAIGN que a enviou. O snapshot inclui o nome, o idioma, o canal, o WABA, o destinatário de campanha, os índices e payloads dos botões. Um fingerprint registra a configuração do template e outro vincula o snapshot efetivamente preparado ao ledger.

A empresa precisa estar liberada pelo controle geral e ter autorização comercial própria, registrada com administrador e data. A migration cria o gate comercial com valor false. As rotas administrativas, a vinculação CONFIGURED e a publicação não concedem essa autorização. A FK composta do responsável fica no PostgreSQL. Os schemas expõem os campos escalares para preservar a geração de Company.id no Prisma 5.

A entrada valida o evento autenticado, o clique técnico, a origem exata, o escopo completo e a janela. A versão publicada, o evento imutável da vinculação e o evento inbound ficam fixados na sessão GENERIC_COMMERCIAL_V1. O runtime CLT e a comparação canônica têm prioridade diante de conflito. Um atendimento humano, uma operação ocupando a autoridade ou uma automação OpenCredit em andamento bloqueia a admissão.

## Despacho e encerramento

O mesmo worker chama o adaptador comercial depois do ciclo CLT. O planner, a ordem causal, a revisão semântica, a persistência em ChatbotEvent e o ledger OutboundOperation são compartilhados com a base genérica. A origem CHATBOT_GENERIC_COMMERCIAL permanece fora da API pública de envio. A reserva e a autorização verificam a geração, lease, slot, versão, gates, vínculo, template e canal. O transporte Meta existente roda após o commit da autorização.

Uma resposta da API com ID válido registra aceitação. Entrega e leitura usam o status Meta autenticado. A operação UNKNOWN mantém o slot e não é reenviada. O callback assinado carrega uma referência à operação e ao token, ligados ao mesmo escopo e destinatário. A transação que resolve UNKNOWN também grava a auditoria em AuthorityEvent. Uma confirmação tardia apenas registra o resultado quando a sessão perdeu autoridade.

HANDOFF persiste o estado final e uma intenção de distribuição em ChatbotEvent, vinculada à empresa, ao canal, à conversa, à sessão, à sequência de finalização e à geração resultante da liberação de autoridade. O worker usa a distribuição existente. Na mesma transação da atribuição, a distribuição bloqueia a conversa e a autoridade, confere a geração e o evento de liberação, grava o histórico e consome a intenção. Uma transição posterior ou uma intenção anterior ao registro da geração termina em DEAD com STALE_HANDOFF. END preserva o status da conversa, libera autoridade, pausa IA e não solicita distribuição.

Desligar o controle geral fecha sessões e cancela operações PREPARED e RESERVED. A autorização e o desligamento disputam o mesmo bloqueio da empresa. Depois que o desligamento confirma, nenhuma autorização nova é emitida. Uma autorização já confirmada pode alcançar o transporte, e um pedido em trânsito pode ser aceito pelo provedor. DISPATCHING e UNKNOWN conservam os dados necessários para rastreamento e reconciliação. Um recibo tardio atualiza o resultado, sem retomar a sessão ou liberar os comandos seguintes. Religá-lo mantém a autorização comercial desativada.

## Upgrade, rollback e limites

A migration PostgreSQL é aditiva e vem depois da 07B. Sessões CLT, sessões sandbox e mensagens legadas conservam seu formato. Os dois schemas Prisma reconhecem os campos adicionados. O adaptador comercial exige as garantias do PostgreSQL e não executa no SQLite.

Com o gate mantido no padrão false, voltar ao código da base não exige remover tabelas ou campos. Caso existam sessões comerciais sintéticas em homologação, encerre-as pelo controle geral e aguarde a liberação de autoridade antes de voltar ao binário anterior. Operações UNKNOWN devem continuar no banco para reconciliação autenticada. Se houver intenções de HANDOFF pendentes em homologação, resolva-as com a versão que valida a geração antes de voltar a um binário da 07C anterior a essa proteção.

Se o provedor não emitir um callback autenticável após uma resposta inconclusiva, a operação permanece UNKNOWN. Os testes usam transporte interceptado e dados sintéticos. A integração com Meta real fica fora da validação desta etapa.
