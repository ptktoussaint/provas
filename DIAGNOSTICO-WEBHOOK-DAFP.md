# Diagnóstico: resultados DAFP "Ambíguo — conferir canal" e devolução da Role base sem ACK

Escrito em 30/11/2026. **Sem segredos**: nenhum token, chave ou URL de webhook aparece aqui nem nos Logs novos.

**Limite desta investigação:** foi feita só pelo código e pelos sintomas relatados. Não tenho acesso ao Render, ao banco, ao BotGhost nem ao Discord. Onde a causa depende de algo que só se vê lá, está marcado como **pendente**, com o que olhar.

## 1. O que está PROVADO

### 1.1 O BotGhost recebeu o webhook e o claim chegou ao site e foi aceito
Os estados que você vê só existem se o claim tiver sido aceito:
- **"Ambíguo — a reserva venceu sem confirmação"**: o site só chega a esse estado a partir de uma reserva (`claimed`) vencida. Sem claim, o aviso nunca sai de `pending`/`dispatched`.
- **Devolução da Role base com "Reserva vencida sem confirmação do BotGhost (ack)"**: esse texto só é gravado quando uma reserva só-cargos vence.

Portanto o disparo do webhook, a URL e o `claim` funcionam. O problema está **depois do claim**.

### 1.2 Por que a reserva "venceu"
- A reserva dura **2 minutos** (`LEASE_MS`), contados do claim.
- Ela vence quando o site **não registra um ack válido** nesse prazo.
- Isso inclui "o BotGhost não chamou o ack" e "o BotGhost chamou e o site recusou". **Até hoje o site não guardava as recusas de ack** (400/409), então os dois casos eram indistinguíveis.

### 1.3 O código do site não mudou durante a falha
- Último commit em `botghost/`: **26/09/2026**. A `main` não tem commit novo desde **04/10**.
- O resultado entregue às 00:24:59 e os que ficaram ambíguos às 15:57 e 16:11 passaram pelo **mesmo código** de avisos. Uma regressão de código nesse trecho é improvável.
- Isso não exclui mudança de variável de ambiente, banco, Render, BotGhost ou Discord.

### 1.4 Um HTTP 200 do disparo NÃO é publicação
O site nunca tratou assim: depois do 200 o aviso fica `dispatched` e só vira entregue com claim + ack. Se nenhum claim vem em 3 minutos, volta para a fila (`not_claimed_retry`).

### 1.5 Contrato de URLs e resposta (item 7)
- **Caminhos:** `POST /api/integrations/botghost/notifications/{id}/claim` e `/ack`, iguais ao `BOTGHOST-MONTAGEM.md`.
- **Resposta:** `{ ok, code, message, data }`, com os campos de `claimResponse` documentados em `BOTGHOST_DAFP_IMPLEMENTACAO.md` (seção F).
- **Conferido por teste:** a suíte passou a 116 testes de integração, incluindo o fluxo DAFP completo.

### 1.6 Duas notificações simultâneas (resultado + devolução) não se misturam no site
Reproduzido em teste: as duas reservas ficam abertas ao mesmo tempo com tokens diferentes. O ack só vale para o aviso e o token certos; um token trocado é recusado e **fica registrado**. Não consigo provar nada sobre misturas de variáveis dentro do evento do BotGhost.

### 1.7 Defeito real do site, descoberto e corrigido
**Mecanismo reproduzido com o código antigo:**
1. O `claim` marcava o aviso como "reservado" e só depois montava o conteúdo.
2. Qualquer erro inesperado nessa montagem (banco, modelo, dado inconsistente) deixava o aviso **reservado**, com a ação da reserva em branco, e o BotGhost recebia um HTTP 500.
3. Dois minutos depois, o aviso virava **"Ambíguo — a mensagem pode ter sido publicada. Confira o canal"**, mesmo sem nada ter chegado ao BotGhost.

Esse caminho produz **exatamente** o sintoma relatado. O teste `botghostTrace` e uma reprodução com o arquivo antigo confirmam: erro no claim → `claimed` → `ambiguous`, com o texto idêntico.

**Isso NÃO prova que foi isto que aconteceu na produção.** Mostra que o site tinha esse defeito e que ele mascarava a causa. Como saber se aconteceu: seção 3.

## 2. O que está PENDENTE (hipóteses, por plausibilidade)

| # | Hipótese | A favor | Contra / falta | Como confirmar |
|---|---|---|---|---|
| A | **O evento do BotGhost falha depois do claim e não avisa o site.** Num resultado, o fluxo documentado faz primeiro os cargos (ADD), depois publica e só então confirma. Se um passo do Discord falha (cargo acima do bot, permissão, membro que saiu, limite de requisições) e não há ramo de falha que chame `ack` com `outcome: "failed"`, o site só vê a reserva vencer. | Explica juntas as três coisas: a mensagem **não aparece** no canal, a devolução (só cargo) também falha e **nada mudou no BotGhost**. | Não há registro do evento do BotGhost aqui. | Histórico de execuções do evento no painel do BotGhost, se existir (não verifiquei); Discord: cargo do bot acima da Role base e dos cargos de aprovado, permissão "Gerenciar cargos", permissões do canal 1226642999551987823. |
| B | **Mudança no Discord ou na conta do bot** que não aparece como "mudança no BotGhost": permissões do canal, ordem dos cargos, bot expulso/readicionado, token do bot reiniciado. | O mesmo fluxo funcionou às 00:24:59. | Sem evidência. | Perguntas da seção 4. |
| C | **O ack é enviado e o site o recusa** (ex.: `messageId` vazio por falha na publicação, corpo que não é JSON, token de outra reserva). | Possível. | Até hoje invisível. | Seção 3, linha `ack_refused`. |
| D | **Erro interno no claim** (defeito 1.7) em algum aviso. | Mecanismo provado. | Ocorrência não provada. | Seção 3. |
| E | **Variáveis do evento misturadas** entre execuções simultâneas (resultado + devolução do mesmo aluno). | Os dois avisos nascem no mesmo segundo. | O site isola por token (provado); o comportamento do BotGhost não é verificável aqui. | `ack_refused` com `tokenMatches: false`. |

**Descartado com evidência:** URL/caminho do claim e do ack (o claim chegou); regressão de código do site (1.3); confundir 200 do disparo com publicação (1.4).

## 3. Como ler a evidência (depois do deploy desta correção)

### 3.1 Na aba Integração BotGhost → fila de avisos → botão **Histórico**
Mostra a linha do tempo de cada aviso e a **ação da última reserva**. Funciona também para os 40 avisos antigos que já estão ambíguos: o campo vem do banco.

| O que aparece | Significa |
|---|---|
| `webhook_ok` mas **nunca** `claimed` | O BotGhost aceitou o disparo e o evento não chamou o claim. Confira o evento no BotGhost. |
| `claimed` e tipo da reserva **"— conteúdo nunca foi entregue"** (+ `claim_error`) | **Erro interno do site** (defeito 1.7). A mensagem de erro está no histórico. |
| `claimed`, tipo **send** (ou none), **sem** `ack_refused` | O site entregou o conteúdo e o BotGhost **não chamou o ack** (hipóteses A/B). |
| `ack_refused invalid_message_id` com `hasMessageId` falso | O BotGhost chamou o ack sem ID de mensagem: a publicação falhou ou a variável está errada. |
| `ack_refused lease_mismatch` com "token não confere" | Ack ligado à reserva errada (hipótese E). |
| `ack_refused invalid_json` | O corpo do ack saiu quebrado do BotGhost. |

### 3.2 Nos Logs do Render (uma linha JSON por evento, campo `event`)
| Evento | Quando | Campos principais |
|---|---|---|
| `webhook_dispatch` | Disparo do webhook | `notificationId`, `kind`, `attempt`, `httpStatus`, `durationMs`, `ok`, `error` |
| `webhook_held` | Disparo retido (devolução que o claim recusaria) | `reason` |
| `http_claim` / `http_ack` | Todo pedido de claim/ack, inclusive recusado por chave, limite ou corpo ilegível | `notificationId`, `httpStatus`, `code`, `durationMs` |
| `claim_accepted` | Reserva criada e conteúdo entregue | `action`, `claimCount`, `durationMs` |
| `claim_refused` | Claim recusado de propósito (nada a fazer, ainda não pode...) | `code`, `to` |
| `claim_error` | Erro inesperado no claim (reserva desfeita) | `error`, `to` |
| `ack_accepted` / `ack_refused` | Todo ack | `outcome`, `httpStatus`, `code`, `tokenSent`, `tokenMatches`, `hasMessageId`, `messageIdValid`, `leaseAgeMs` |
| `lease_expired` | Reserva venceu | `from`, `to`, `reason`, `action`, `leaseAgeMs` |
| `dispatch_not_claimed` | Webhook disparado e nenhum claim em 3 minutos | `to`, `leaseAgeMs` |

**Nunca aparecem:** token da reserva, chave do site, chave ou URL do webhook, links de prova, nomes e conteúdo de mensagens.

### 3.3 Para saber **hoje** (sem deploy) se houve erro interno no claim
Procure nos Logs do Render por `[botghost-api] erro interno`. Se existir, o texto depois dos dois pontos é o erro real. Se não existir nada no período, a hipótese D cai.

## 4. O que mudou no código (correção)

1. **Claim sem estado preso:** erro inesperado ao montar o aviso agora desfaz a reserva na hora. O aviso volta à fila com espera crescente e, se persistir, esgota em "com falha". O motivo vai no histórico e no Log (`claim_error`), e o BotGhost recebe `500 claim_error`. Pelo contrato, qualquer resposta diferente de 200 faz o BotGhost não fazer nada.
2. **"Ambíguo" só quando é ambíguo:**
   - uma reserva que venceu **sem o site ter entregue conteúdo** ao BotGhost volta para a fila (não é mais "a mensagem pode ter saído");
   - envio com conteúdo entregue e sem ack continua **ambíguo**, como antes (conservador);
   - a ação da reserva volta a nulo a cada nova reserva, para não herdar `send` de uma tentativa antiga.
3. **Todo ack recusado deixa rastro** no histórico e no Log, com o motivo e se o token confere. Inclui corpo que não é JSON.
4. **Rastro do disparo:** o histórico agora diz `HTTP 200 em 412 ms (disparo aceito; a publicação só vale com claim + ack)`.
5. **Aba Integração:** botão **Histórico** em cada aviso (somente leitura).

**Não foi alterado:** provas, questões, notas, históricos, configurações, nem nenhum aviso existente. Os 40 ambíguos e os 2 com falha continuam como estão; **nada foi reenviado nem marcado como entregue**.

## 5. Teste controlado de UM resultado DAFP

### 5.1 Automatizado (já roda na suíte, sem Discord nem BotGhost reais)
`test-integration/botghostTrace.integration.test.js`, caso 1: um aluno, uma prova DAFP, do início ao fim.
- o webhook é disparado (HTTP 200, duração registrada);
- o claim entrega o resultado para o canal 1226642999551987823 (`send`, com cargos);
- o ack confirma e o aviso termina `delivered`;
- o aviso de devolução, que ficou redundante, é cancelado;
- os Logs trazem a cadeia completa e nenhum segredo.

Os outros casos cobrem: resultado e devolução simultâneos, erro no claim, vencimentos, recusas de ack e disparo com falha.

### 5.2 Na produção, um por vez, depois do deploy
**Passo 0: sem cargos e sem aluno.** Aba **Mensagens do Bot**: envie um **teste** do modelo do resultado DAFP para o **canal de teste**. Isso exercita webhook → claim → publicação → ack no BotGhost.
- Terminou "Entregue": o ramo de publicação e o ack do BotGhost funcionam.
- Não terminou: abra o **Histórico** do aviso e use a tabela da seção 3.1.

**Passo 1: um resultado real, de uma conta de teste.** Use uma conta sua que possa ter cargos mexidos. Opcional e recomendado: troque o "Canal padrão de resultados DAFP" por um canal privado de teste e volte ao 1226642999551987823 depois. Faça **uma** prova curta, finalize e acompanhe:
- Histórico esperado: `created` → `webhook_ok HTTP 200` → `claimed` → `delivered`;
- Logs esperados: `webhook_dispatch` → `http_claim 200` → `claim_accepted` → `http_ack 200` → `ack_accepted`;
- no Discord: a mensagem no canal e os cargos conforme a nota.

**Só depois de o passo 1 dar certo:** trate os 40 ambíguos **um por vez**. Para cada um, confira se a mensagem está no canal:
- se estiver, use **Já está no canal** e informe o ID;
- se não estiver, **Reenviar**.

**Não reenvie em massa** e não use "Já está no canal" sem ter visto a mensagem. Cada reenvio de resultado repete o envio e os cargos (os cargos são idempotentes).

## 6. Perguntas que ajudam a fechar a causa
1. O que aconteceu entre **00:24:59** e **15:57** de 30/11? Mudança de cargos, de permissões do canal, do bot (expulso, readicionado, token), reinício ou troca de serviço no Render, mudança de variáveis?
2. Houve mudança nas provas DAFP (cargo de aprovado, canal próprio da prova, nova prova)?
3. Os Logs do Render contêm `[botghost-api] erro interno`? (seção 3.3)
4. O BotGhost mostra algum erro de execução do evento do webhook nesses horários?
5. No Histórico dos avisos novos (depois do deploy), qual linha da tabela 3.1 aparece?

## 7. Os cinco campos de cargo do claim (`DAFP_STARTED`)

**O corpo devolvido por um claim não é guardado** (nem no banco, nem nos Logs do Render, de propósito: leva o `leaseToken`). Por isso, para uma reserva anterior a esta versão (como a da tentativa `…32eb96`) o payload exato **não pode ser reconstituído**. O que o banco guarda dela é só `lease.action` (`none`), `lease.baseRoleAction` e `lease.memberDiscordId`, e o aviso foi criado com `payload.baseRoleId` e `payload.memberDiscordId`.

A partir desta versão cada claim grava `lease.claimDiag`, exibido na aba **Integração BotGhost → Histórico** do aviso, com valor e tipo de:

| Campo no claim (`data.<campo>`) | Valor esperado em `DAFP_STARTED` | Tipo |
|---|---|---|
| `notificationActionType` | `DAFP_STARTED` | texto |
| `roleAction1Enabled` | `true` | **texto** (`"true"`, não o booleano `true`) |
| `roleAction1Type` | `REMOVE` | texto |
| `roleAction1RoleId` | Role base (a removida no início da prova) | texto (ID do Discord) |
| `roleAction1MemberDiscordId` | ID Discord do aluno | texto (ID do Discord) |

Também mostra: `publishMessage` (`false`), se a Role é igual à Role base **configurada hoje** e à **gravada no aviso**, e se o aluno é igual ao gravado no aviso. Nos Logs do Render, o evento `claim_accepted` traz `actionType`, `publishMessage`, `role1Enabled`, `role1Type`, se os dois IDs vieram preenchidos e as três comparações (sem os IDs).

Atenção ao nome: o campo é **`roleAction1Enabled`** (com o número 1). **`roleActionEnabled` não existe** no contrato; se o BotGhost usa `{…roleActionEnabled}` a variável sai vazia e a condição `= true` nunca bate. O valor também é o **texto** `true`: uma condição que compare com booleano pode não casar, conforme como o BotGhost converte.
