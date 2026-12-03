# Rascunhos do editor visual

Base da Etapa 04: `2c9f53a6d277d14da64210e88f967f19c75b4a7d` (PR #268).

`ChatbotVisualDraft` armazena documentos editáveis por empresa. `content` guarda o bloco inicial, os blocos e suas conexões. `layout` guarda posições na mesma ordem dos blocos, posição do gatilho e viewport opcional. O servidor valida o formato, os limites, as referências internas e a revisão antes da gravação. Campos vazios e grafos incompletos são aceitos.

`ChatbotFlow` e `ChatbotFlowVersion` continuam sendo as fontes das definições operacionais. Uma versão publicada pode servir de origem para criar um rascunho independente. Campanhas e sessões não referenciam a tabela de rascunhos. O editor salva apenas mediante ação explícita. Arquivar e restaurar atualizam a revisão, assim como salvar. Em conflito, a cópia local fica aberta até o administrador optar por descartá-la e recarregar.

A migration é aditiva e não faz backfill. O rollback do aplicativo pode manter a tabela sem uso. Qualquer remoção posterior da tabela exige preservação dos rascunhos existentes. O limite é de 100 blocos e 512 KiB por documento. A listagem carrega até 30 rascunhos por página. O viewport é registrado ao salvar e não dispara gravações por si só.
