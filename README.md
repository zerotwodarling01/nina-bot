# Nina Bot

Base inicial do servidor da Nina Bot. O servidor roda no Hostless e mantém os dados recebidos do A10s somente na RAM do processo.

## Inicialização

Requisitos: Node.js 20 ou superior.

    npm install
    npm start

Configure estas variáveis no ambiente do Hostless:

- `A10S_TOKEN`: segredo compartilhado entre o servidor e o A10s. Use um valor longo e aleatório.
- `PAIRING_ACCESS_TOKEN`: segredo separado usado para entrar no painel web.
- `PORT`: fornecida pelo Hostless.

Não coloque nenhum desses tokens no código, no GitHub ou em URLs. O painel pede o `PAIRING_ACCESS_TOKEN` no formulário e o envia no cabeçalho Authorization.

## Painel web

- URL fixa: https://nina-bot.hostless.app/
- `GET /` e `GET /login`: entregam a página de login.
- `POST /api/pairing/request`: solicita o código de pareamento.

Exemplo de solicitação HTTP:

    POST https://nina-bot.hostless.app/api/pairing/request
    Authorization: Bearer <PAIRING_ACCESS_TOKEN>
    Content-Type: application/json

    {"phoneNumber":"5598999999999"}

O número deve conter de 8 a 15 dígitos, incluindo DDI e DDD. A resposta de sucesso é:

    {"ok":true,"code":"ABCD-EFGH"}

Erros possíveis: `unauthorized`, `invalid_json`, `payload_too_large`, `invalid_phone_number`, `a10s_offline`, `pairing_timeout` e `pairing_failed`.

## Conexão A10s

O A10s inicia a conexão de saída para:

    wss://nina-bot.hostless.app/a10s

Autenticação no handshake:

    Authorization: Bearer <A10S_TOKEN>

Exemplo Node.js no A10s usando o pacote ws:

    import WebSocket from "ws";

    const socket = new WebSocket("wss://nina-bot.hostless.app/a10s", {
      headers: {
        Authorization: "Bearer " + process.env.A10S_TOKEN
      }
    });

    socket.on("open", () => console.log("Conectado ao servidor Nina"));
    socket.on("message", (data) => console.log("Nina:", data.toString()));

## Contrato de pareamento A10s

Quando o painel solicita um código, o servidor envia ao A10s:

    {
      "type": "pairing:request",
      "requestId": "UUID",
      "phoneNumber": "5598999999999"
    }

O A10s deve chamar a rotina de pareamento do Baileys usando `phoneNumber` e responder pelo mesmo WebSocket com o mesmo `requestId`.

Sucesso:

    {
      "type": "pairing:result",
      "requestId": "UUID",
      "code": "ABCD-EFGH"
    }

Falha:

    {
      "type": "pairing:error",
      "requestId": "UUID",
      "code": "pairing_failed"
    }

O servidor aguarda até 30 segundos. Se o A10s desconectar, for substituído ou não responder dentro do prazo, a solicitação HTTP termina com erro. O A10s não deve enviar o `A10S_TOKEN` ou o `PAIRING_ACCESS_TOKEN` nas mensagens.

Ao conectar, o servidor envia:

    {"type":"server:ready","protocol":1}

## Protocolo de armazenamento em RAM

Cada mensagem é um objeto JSON. `requestId` é opcional e relaciona respostas a solicitações.

Gravar ou atualizar:

    {"type":"storage:set","key":"auth:creds","value":{"example":true},"requestId":"1"}

Resposta:

    {"type":"storage:stored","key":"auth:creds","requestId":"1"}

Ler:

    {"type":"storage:get","key":"auth:creds","requestId":"2"}

Resposta:

    {"type":"storage:value","key":"auth:creds","exists":true,"value":{"example":true},"requestId":"2"}

Apagar:

    {"type":"storage:delete","key":"auth:creds","requestId":"3"}

Resposta:

    {"type":"storage:deleted","key":"auth:creds","deleted":true,"requestId":"3"}

## Rotas e comportamento

- `GET /health`: informa se o servidor está ativo e se o A10s está conectado.
- `/a10s`: WebSocket autenticado por `A10S_TOKEN`.
- O armazenamento é um `Map` em memória. Não há gravação em arquivos, SQLite ou armazenamento persistente.
- Os dados permanecem enquanto o processo estiver vivo, inclusive durante uma reconexão do A10s.
- Se o Hostless reiniciar ou o processo encerrar, todo o conteúdo da RAM será perdido. O A10s deverá reenviar os dados necessários após reconectar.
- O limite de cada mensagem WebSocket é 1 MiB.
- Apenas uma conexão A10s fica ativa por vez. Uma conexão nova substitui a anterior.

## Limites de segurança em memória

- Armazenamento em RAM: até 1.000 chaves, 256 KiB por valor e 4 MiB no total.
- Atualizações da mesma chave contabilizam apenas a diferença de tamanho.
- Ao atingir qualquer limite, o servidor rejeita a gravação com `storage_limit_reached` ou `storage_value_too_large`; ele não apaga dados antigos automaticamente.
- Pareamento: até 10 solicitações simultâneas. Novas solicitações recebem HTTP `429` com `too_many_pairing_requests`.
- Mensagens recebidas de uma conexão A10s antiga são ignoradas depois que uma conexão mais nova assume o lugar.
- Os limites são por processo e os dados continuam voláteis: reiniciar o servidor apaga o armazenamento em RAM.
