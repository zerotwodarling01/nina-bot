import 'dotenv/config';
import http from 'node:http';
import { createInterface } from 'node:readline/promises';
import makeWASocket, { DisconnectReason } from '@whiskeysockets/baileys';
import pino from 'pino';
import { connectDatabase } from './database.js';
import { useTursoAuthState } from './auth-state.js';

const logger = pino({ level: process.env.LOG_LEVEL || 'info' });
const initialHttpPort = Number(process.env.HTTP_PORT || 8080);

let socket;
let reconnectTimer;
let shuttingDown = false;
let connectionStatus = 'starting';
let pairingCodeGeneratedAt = null;

const server = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ok: true,
      service: 'nina-bot',
      http: 'online',
      whatsapp: connectionStatus
    }));
    return;
  }

  if (req.url === '/status') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      whatsapp: connectionStatus,
      pairingCodeGeneratedAt
    }));
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

function listenOnAvailablePort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    logger.error({ port }, 'Nenhuma porta HTTP válida disponível.');
    return;
  }

  server.once('error', error => {
    if (error.code === 'EADDRINUSE') {
      logger.warn({ port, nextPort: port + 1 }, 'Porta HTTP ocupada. Tentando a próxima porta.');
      listenOnAvailablePort(port + 1);
      return;
    }

    logger.error(error, 'Falha no servidor HTTP');
  });

  server.listen(port, '0.0.0.0', () => {
    logger.info({ port }, 'HTTP server online');
  });
}

listenOnAvailablePort(initialHttpPort);

async function startWhatsApp() {
  if (shuttingDown) return;

  try {
    connectionStatus = 'connecting';

    const { state, saveCreds } = await useTursoAuthState();
    await saveCreds();
    const sock = makeWASocket({
      auth: state,
      logger,
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false
    });

    socket = sock;
    let pairingCodeRequested = false;

    sock.ev.on('creds.update', () => {
      saveCreds().catch(error => logger.error(error, 'Falha ao salvar credenciais no Turso'));
    });

    sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      if (qr && !state.creds.registered && !pairingCodeRequested) {
        pairingCodeRequested = true;
        const terminal = createInterface({ input: process.stdin, output: process.stdout });
        try {
          const answer = await terminal.question('\n📱 Digite seu número do WhatsApp com DDI e DDD: ');
          const phoneNumber = answer.replace(/\D/g, '');

          if (!/^\d{8,15}$/.test(phoneNumber)) {
            connectionStatus = 'awaiting_phone_number';
            logger.error('Número inválido. Reinicie o app e informe o número com código do país, DDD e apenas dígitos.');
            return;
          }

          const code = await sock.requestPairingCode(phoneNumber);
          pairingCodeGeneratedAt = new Date().toISOString();
          connectionStatus = 'pairing_code_ready';
          logger.info({ pairingCode: code }, 'Código de pareamento gerado. Digite-o no WhatsApp em Dispositivos conectados > Conectar dispositivo > Conectar com número de telefone.');
        } catch (error) {
          connectionStatus = 'pairing_code_error';
          logger.error(error, 'Falha ao gerar código de pareamento');
        } finally {
          terminal.close();
        }
      }

      if (connection === 'open') {
        connectionStatus = 'connected';
        logger.info('WhatsApp conectado.');
      }

      if (connection === 'close') {
        connectionStatus = 'disconnected';

        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;

        logger.warn({ statusCode, loggedOut }, 'Conexão WhatsApp encerrada.');

        if (!loggedOut && !shuttingDown) {
          clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(() => {
            startWhatsApp().catch(error => logger.error(error, 'Falha ao reconectar'));
          }, 5000);
        } else if (loggedOut) {
          logger.error('Sessão desconectada pelo WhatsApp. Será necessário parear novamente.');
        }
      }
    });
  } catch (error) {
    connectionStatus = 'error';
    logger.error(error, 'Falha ao iniciar WhatsApp');
    if (!shuttingDown) {
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        startWhatsApp().catch(err => logger.error(err, 'Falha ao reiniciar conexão'));
      }, 10000);
    }
  }
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'Encerrando Nina Bot...');
  clearTimeout(reconnectTimer);

  try {
    socket?.end(undefined);
  } catch (error) {
    logger.warn(error, 'Erro ao encerrar socket');
  }

  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

try {
  await connectDatabase();
  logger.info('Turso conectado e tabela de autenticação pronta.');
  await startWhatsApp();
} catch (error) {
  logger.fatal(error, 'Não foi possível iniciar a aplicação');
  process.exitCode = 1;
}
