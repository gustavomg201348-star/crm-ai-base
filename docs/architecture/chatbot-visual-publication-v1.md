# Publicação de fluxos visuais — Etapa 07A

## Estados no CRM

| Estado | Registro |
| --- | --- |
| Rascunho editável | ChatbotVisualDraft, com revisão e geometria próprias |
| Versão publicada | ChatbotFlowVersion em PUBLISHED, com número, definição canônica e data |
| Última publicação | ChatbotFlow.publishedVersionId do fluxo visual |
| Versão vinculada | Versão registrada na vinculação da campanha CLT |
| Atendimento comercial ativo | Controle CLT da empresa e vínculo habilitado, sujeitos às proteções do runtime existente |

## Publicação atômica

O editor envia apenas a revisão salva do rascunho e o ID da versão mais recente que consultou. A API exige ADMIN e usa a empresa da sessão. A transação serializável reconfirma o administrador, carrega o rascunho dessa empresa, valida seu documento com o mesmo diagnóstico do editor e aplica o contrato executável dos sete blocos. IDs e ordenação das etapas, opções e condições permanecem no documento canônico. A geometria e o viewport pertencem ao rascunho.

A comparação e troca (CAS) da revisão do rascunho consome a revisão publicada. O ponteiro esperado do fluxo trata concorrência entre dois rascunhos da mesma linhagem. Um conflito preserva a cópia local e permite recarregar explicitamente. O banco grava o rascunho, a versão e o ponteiro em uma única transação. Uma definição idêntica à última versão não gera duplicata.

Cada linhagem visual possui seu próprio ChatbotFlow, criado com isActive=false. Um rascunho criado de uma publicação visual permanece nessa linhagem. Ao copiar uma versão legada, como CLT, um novo fluxo visual é criado na primeira publicação. A operação verifica que o destino é visual, está inativo e não possui vínculo CLT. Ela grava somente rascunho, fluxo e versão. A validação de sessões, a comparação canônica CLT e os caminhos de autoridade, envio e ingestão continuam a usar seus contratos existentes.

O histórico usa ChatbotFlowVersion como fonte. O SHA-256 é calculado sobre a definição canônica imutável. O identificador opaco das publicações visuais registra a revisão consumida e o ID do autor; a data já é persistida em publishedAt. O nome é consultado na empresa e o ID permanece disponível caso o usuário seja removido. Versões legadas podem não ter autoria registrada. Essa escolha mantém a trilha de publicação no registro protegido pelo gatilho PostgreSQL existente sem alterar a definição executável ou exigir migration.

## Revisão e rollback

A imutabilidade de atualização e exclusão em PostgreSQL é aplicada pelo gatilho existente. A visualização usa o visualizador do CRM. As versões são comparadas pela identidade, pelo conteúdo e pela ordem dos blocos, além da etapa inicial. Layouts anteriores são reorganizados pelo visualizador a partir da definição.

O rollback consiste em voltar ao código anterior. Os registros continuam no banco e os fluxos visuais permanecem inativos. A interface anterior não oferece o histórico visual. SQLite local oferece a proteção pela API, sem o mesmo gatilho global de imutabilidade do PostgreSQL. A interface exibe o nome atual do autor e mantém o ID estável para referência.
