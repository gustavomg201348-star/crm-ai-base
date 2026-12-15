# Histórico de atendimento: mídias e respostas

- Mídias históricas com `mediaId` usam a rota autenticada, vinculada ao atendimento atual e ao mesmo contato, canal e empresa. A autorização é verificada novamente antes de entregar a resposta.
- Uma mídia histórica que falha ao carregar apresenta indicação de indisponibilidade. Em documentos, o primeiro clique verifica a disponibilidade; após a confirmação, um novo clique abre ou baixa o arquivo. A verificação é feita sob demanda e não guarda o corpo da resposta.
- Mídias históricas disponíveis somente por URL não são carregadas nem expostas pela consulta do histórico. A interface indica “Mídia antiga indisponível.” e preserva os demais dados da mensagem. A disponibilidade de um `mediaId` também depende da retenção e resposta do provedor.
- Citações históricas exigem uma mensagem com identificador do provedor e usam o envio manual durável existente. O aceite de uma citação histórica depende das regras do WhatsApp; uma recusa ou resultado ambíguo não garante reenvio seguro.
- A revogação impede novos acessos autorizados após ser observada. Não recolhe informações já exibidas, baixadas ou despachadas; tampouco garante cancelamento de bytes ou requisições já entregues.
- Reverter o commit desta etapa remove o acesso ampliado a mídias e citações históricas e mantém os registros individuais de atendimento da etapa 02A. Não há migração nem alteração de dados históricos.
