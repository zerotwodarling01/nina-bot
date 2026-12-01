# Nina Bot

Base inicial do servidor da Nina Bot. O servidor roda no Hostless e mantém os dados recebidos do A10s somente na RAM do processo.

## Inicialização

Requisitos: Node.js 20 ou superior.

    npm install
    npm start

Configure a variável obrigatória A10S_TOKEN no ambiente do Hostless. Configure também o mesmo valor no A10s. Não coloque o token no código, no GitHub ou em URLs.

O Hostless fornece a porta pela variável PORT.

## Rotas

- GET /health: informa se o servidor está ativo e se o A10s está conectado.
- /a10s: WebSocket autenticado por Authorization: Bearer <A10S_TOKEN>.

O A10s inicia a conexão de saída para:

    wss://SEU-DOMINIO-HOSTLESS/a10s

Exemplo Node.js no A10s usando o pacote ws:

    import WebSocket from "ws";

    const socket = new WebSocket(process.env.NINA_SERVER_WS, {
      headers: {
        Authorization: "Bearer " + process.env.A10S_TOKEN
      }
    });

    socket.on("open", () => console.log("Conectado ao servidor Nina"));
    socket.on("message", (data) => console.log("Nina:", data.toString()));

## Protocolo de armazenamento em RAM

Cada mensagem é um objeto JSON. requestId é opcional e relaciona respostas a solicitações.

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

Ao conectar, o servidor envia:

    {"type":"server:ready","protocol":1}

## Comportamento

- O armazenamento é um Map em memória. Não há gravação em arquivos, SQLite ou armazenamento persistente.
- Os dados permanecem enquanto o processo estiver vivo, inclusive durante uma reconexão do A10s.
- Se o Hostless reiniciar ou o processo encerrar, todo o conteúdo da RAM será perdido. O A10s deverá reenviar os dados necessários após reconectar.
- O limite de cada mensagem WebSocket é 1 MiB.
- Apenas uma conexão A10s fica ativa por vez. Uma conexão nova substitui a anterior.
- O token é verificado no handshake HTTP do WebSocket e não aparece nos logs.
