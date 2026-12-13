# Imagens no compositor do Atendimento

A colagem usa o evento `paste` do campo de mensagem. O arraste usa os eventos de arquivos do formulário do compositor. O nome, a imagem e a legenda ficam na prévia existente. A confirmação de substituição protege o arquivo já selecionado. O compositor aceita uma imagem PNG ou JPEG de cada vez, conforme os tipos e o limite de 16 MiB da política de mídias existente. A colagem de texto e o arraste fora do compositor mantêm o comportamento do navegador.

O rascunho guarda o arquivo e a URL de prévia em memória, em escopo de conversa e sessão. A URL é revogada na remoção, substituição ou desmontagem. A troca de conversa oculta a prévia e o retorno à mesma conversa na sessão recupera o rascunho. A legenda usa o campo Mensagem. Colar e soltar apenas preparam a prévia. O botão Enviar usa o mesmo controlador durável, endpoint e resposta compacta que o seletor de arquivos. A reconciliação verifica a intenção anterior com `reconcileOnly` e só limpa a prévia cujo arquivo foi admitido com o ID confirmado.

## Capturas sintéticas

| Interface | Antes | Depois |
| --- | --- | --- |
| Desktop 1440 × 900 | [Compositor após colar PNG](evidence/attendance-clipboard/antes-desktop.png) | [Prévia sem envio](evidence/attendance-clipboard/depois-desktop.png) |
| Mobile 390 × 844 | [Compositor após colar PNG](evidence/attendance-clipboard/antes-mobile.png) | [Prévia sem envio](evidence/attendance-clipboard/depois-mobile.png) |

A referência visual usa o build de produção anterior, de `1d09822`. A comparação de código confirmou a mesma marcação de compositor na base `7813bad`. A prova da revisão usa o build de produção local da nova branch, a partir de `7813bad`. As duas execuções usam conversas, imagens e transportes sintéticos. O aviso de dashboard nas capturas vem do mock de endpoints fora do cenário.

## Reprodução

Use a configuração local de navegador descrita em [envio durável de mídia](manual-media-delivery.md) com `QEVORA_CLIPBOARD_TEST=1`. O script `node scripts/test-manual-media-browser.mjs` usa a área de transferência nativa no desktop, eventos sintéticos para os demais formatos e viewport mobile. O mock valida o protocolo compacto e contabiliza POSTs de envio e de verificação separadamente.

## Limites e reversão

A imagem precisa estar disponível como arquivo no evento do navegador. Links e HTML copiados não carregam imagens externas. O teste acionou a área de transferência nativa do Chromium no Windows e simulou a colagem de arquivo no viewport mobile. O teste não usou Safari, aparelhos físicos nem a interface do Windows para recortes. O Ctrl/Command e o menu de contexto dependem do evento nativo do navegador.

A reversão consiste em reverter o commit deste PR. A reversão não requer migração, alteração de configuração ou limpeza de intenções registradas.
