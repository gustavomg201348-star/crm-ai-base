# Confiabilidade inbound WhatsApp — correção 01

Base: `1f5d623e4b6384496d1bd45c9a9683dcb454c982`.

Em PostgreSQL 17.10 descartável, duas conexões Prisma disputaram uma linha
sintética. Com `lock_timeout` local de 50 ms no ensaio, tanto SELECT FOR UPDATE
quanto UPDATE retornaram `PrismaClientKnownRequestError`, código `P2010` e
`meta.code=55P03`. Antes do patch a transação inbound não repetia esse erro;
depois, com liberação do lock entre tentativas, concluiu na segunda tentativa.
O timeout de 50 ms pertence somente ao ensaio; os limites de produção não mudaram.

O retry continua limitado à transação inbound, que agrupa mensagem, sequência,
evento e ingestão verificada em rollback. Não há retry do webhook inteiro nem
repetição automática de transporte externo. A rota classifica falhas Prisma
transitórias reconhecidas em lotes de mensagens como indisponibilidade HTTP 503;
falhas permanentes continuam no tratamento anterior. Autenticação e isolamento
de empresa não mudam.

A correção não torna duráveis os efeitos pós-commit: se uma atualização ou
notificação falhar depois da mensagem persistida, a reentrega pode encontrar a
mensagem existente e retornar antes de concluir esses efeitos. Essa recuperação
é escopo de PR posterior. A origem do erro de produção permanece não comprovada.

Reversão: reverter o commit e publicar separadamente pelo processo autorizado.
Não há migration ou alteração de dados/configuração a desfazer. Monitorar erros
500/503 e reentregas após qualquer publicação autorizada, sem registrar conteúdo.
