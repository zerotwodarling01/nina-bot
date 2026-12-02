# Nina Bot

Servidor da Nina Bot executado no Hostless. O Baileys roda no servidor; o A10s funciona somente como armazenamento persistente das credenciais e keys.

## Dependências

O Hostless deve instalar automaticamente as dependências declaradas no `package.json` durante o deploy:

- `@whiskeysockets/baileys@7.0.0-rc14`
- `pino`
- `ws`

Inicialização:

```bash
npm install
npm start
```

Requer Node.js 20 ou superior.

## Variáveis de ambiente

Configure no Hostless:

- `A10S_TOKEN`: segredo compartilhado com o agente A10s.
- `PORT`: porta interna do servidor. No Hostless, use `8000` (ou a variável `PORT` fornecida pela plataforma).
- `LOG_LEVEL`: nível de log do Pino. O padrão é `silent`.

Não coloque tokens no código, no GitHub ou em URLs.

## Arquitetura e armazenamento

1. O A10s inicia uma conexão WebSocket de saída para `wss://nina-bot.hostless.app/a10s`.
2. O agente autentica usando a mensagem `auth` com o token compartilhado.
3. A Nina responde `auth:ok`; o A10s envia `storage:snapshot` com as credenciais e keys.
4. A Nina restaura o estado em RAM e inicializa o Baileys.
5. Alterações de credenciais e keys são enviadas como `storage:patch`; o A10s grava localmente e confirma com `storage:ack`.
6. Se o A10s reconectar enquanto a Nina continua ativa, o servidor compara os estados e envia as diferenças.

O Hostless não grava credenciais, keys, arquivos de sessão ou banco de dados em disco. O estado ativo da Nina existe somente na RAM do processo. O A10s mantém a cópia persistente local em `data/auth-state.json`.

Se o processo Hostless reiniciar, a Nina recupera o estado do A10s quando a conexão WebSocket voltar.

## Pareamento

Não existe painel web. Se for necessário parear uma sessão nova, o endpoint `POST /api/pairing/request` continua disponível e exige o mesmo `A10S_TOKEN` no cabeçalho `Authorization: Bearer ...`. O próprio Baileys no Hostless gera o código; o A10s não executa Baileys nem comandos.

## Comandos

- `.ping`: responde `Pong! 🩷` no chat em que o comando foi recebido.

## Rotas

- `GET /health`: estado do servidor e conexão A10s.
- `POST /api/pairing/request`: solicita código de pareamento.
- `/a10s`: WebSocket do agente local.

## Segurança

- Use WSS fora de ambientes locais.
- O mesmo `A10S_TOKEN` autentica a conexão do A10s e o endpoint de pareamento.
- Nunca registre tokens, credenciais ou conteúdo das keys nos logs.
- Não habilite persistência em disco no Hostless.
