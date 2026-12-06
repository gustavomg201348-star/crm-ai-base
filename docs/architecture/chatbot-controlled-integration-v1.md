# Integração controlada do chatbot visual · 06E

Base `98669d13d7d8154430de12991de0ba07c284d9fe`. Os dois jobs do CI pós-merge #47653460968 passaram. A leitura do deploy Railway confirmou o mesmo SHA e a migration `20261204120000_chatbot_generic_authority_guard`. O commit `40ab056` está na base.

A interface interna do sandbox liga o armazenamento 06C e a autoridade 06D ao transporte simulado. Ela exige um ADMIN do escopo, uma chave explícita de sandbox e uma versão imutável publicada. Os testes publicam versões apenas em banco descartável. A interface é chamada explicitamente por testes, sem rota, worker ou acesso à rede. O armazenamento existente controla o próximo comando, a geração, a expiração e o desligamento por empresa.

```mermaid
flowchart TD
    A[Versão imutável e sandbox] --> B[Admissão e autoridade em transação]
    B --> C[Evento inicial ou resposta correlacionada]
    C --> D[Planner registra sequência e estado pendente]
    D --> E[OutboundOperation reserva o próximo comando]
    E --> F[Revalidar e autorizar]
    F --> G[Simulador local assina recibo]
    G --> H[Verificar e persistir recibo]
    H -->|Comandos restantes| E
    H -->|Último recibo válido| I[Confirmar revisão semântica]
    I -->|Prompt| C
    I -->|HANDOFF ou END| J[Liberar geração ainda pertencente à sessão]
    F -->|Prazo expirado sem recibo| K[UNKNOWN exige reconciliação]
    K -->|Prova válida e quiescência explícita| H
```

O permit emitido na transação 06D entrega identidade, fingerprint, geração, token e horário do banco. O simulador emite somente IDs sintéticos e não usa relógio de outra máquina para assinar o recibo. A validação HMAC e a persistência do resultado permanecem no protocolo existente. O teste pode carregar os bytes novamente após reinício usando a mesma chave, mas um permit consumido jamais é autorizado duas vezes. Recuperação antes da reserva reabre a leitura do ledger. Uma reserva ainda válida pode ser usada com o token original. Se a autorização ocorreu e o recibo não foi gravado, a operação mantém o bloqueio até reconciliar UNKNOWN; a execução não reenvia a mensagem.

HANDOFF libera para a fila humana conceitual, mantendo o atendente se houve tomada concorrente. END preserva o status, deixa a IA pausada e devolve a autoridade apenas se a geração for a mesma. Ambos reutilizam o fechamento transacional 06D. A distribuição comercial, a interface de publicação/ativação e a prova de entrega externa exigem autorização e gates separados na Etapa 07. A chave e recibos deste teste são incapazes de comprovar entrega comercial. Sem migration adicional.

O teste ponta a ponta usa PostgreSQL descartável. O cenário comercial simulado usa definições próprias de teste e cobre Sim e Não, melhor proposta e valor desejado. O cenário de menu comprova ordem das mensagens, botões e lista por ID técnico, captura e ambos os terminais. Os cenários de interrupção usam dois clientes independentes para reconstruir a interface e disputam uma reserva real do banco. O ajuste do prazo no fixture representa passagem de tempo; nenhum prazo operacional é alterado.
