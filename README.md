# Nina Bot

Bot WhatsApp com Baileys, servidor HTTP e persistência de autenticação no PostgreSQL gerenciado pelo Hostless.

## Requisitos

- Node.js 20 ou superior
- PostgreSQL 17
- Uma variável `DATABASE_URL`
- Uma variável `PAIRING_ACCESS_TOKEN` com pelo menos 24 caracteres

## Variáveis do Hostless

Configure no serviço da Nina Bot:

- `DATABASE_URL`: URL de conexão fornecida pelo serviço PostgreSQL `nina-db`.
- `PAIRING_ACCESS_TOKEN`: segredo longo e aleatório usado somente para proteger o pareamento pelo navegador.
- `PORT`: porta HTTP, normalmente `8000`.
- `LOG_LEVEL`: nível do Pino; padrão `silent`.

Não coloque credenciais no GitHub, no código ou em URLs públicas.

## Arquitetura

- `src/index.js`: inicialização e encerramento.
- `src/server.js`: HTTP, health check e página de pareamento.
- `src/bot.js`: conexão Baileys, reconexão e comandos.
- `src/auth-state.js`: integração do estado de autenticação Baileys.
- `src/database.js`: pool PostgreSQL e persistência.

O PostgreSQL mantém uma linha para as credenciais e linhas individuais para as chaves do Baileys. As atualizações de cada lote de chaves são gravadas em uma transação. O pool usa no máximo duas conexões e não mantém conexões ociosas por longos períodos.

A estrutura `nina_auth_state` é criada automaticamente na primeira inicialização. Não é necessário executar SQL manualmente.

O serviço do bot e o banco devem permanecer separados. O bot não depende do A10s nem de um agente WebSocket para persistir a sessão.

## Pareamento pelo navegador

Acesse a URL pública do serviço. Informe o `PAIRING_ACCESS_TOKEN` e o número com código do país e DDD. O token fica somente na memória da página e é enviado no cabeçalho Authorization. O código retornado deve ser inserido na tela de dispositivos conectados do WhatsApp.

## Rotas

- `GET /`: painel de pareamento.
- `GET /health`: estado HTTP, PostgreSQL e conexão WhatsApp.
- `POST /api/pairing/request`: solicita o código de pareamento.

## Comandos iniciais

- `.ping`: responde `Pong! 🩷`.

## Desenvolvimento

```bash
npm install
cp .env.example .env
npm run check
npm start
```

Para executar o teste HTTP sem iniciar uma conexão WhatsApp, defina `NINA_BOT_DISABLE_WHATSAPP=1`. Essa variável é destinada aos testes, não à implantação normal.
