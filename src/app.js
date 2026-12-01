import 'dotenv/config';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { RemoteAuthStore } from './remote-auth-store.js';
import makeWASocket, { DisconnectReason, normalizeMessageContent, fetchLatestBaileysVersion, fetchLatestWaWebVersion } from '@whiskeysockets/baileys';
import pino from 'pino';
import { createSharedAuthStateLoader, getAuthRecoveryAction, isPairingReadyForPhoneCode } from './auth-state.js';

const logger = pino({ level: process.env.LOG_LEVEL || 'info' });
const initialHttpPort = Number(process.env.PORT || process.env.HTTP_PORT || 8080);
const pairingAccessToken = process.env.PAIRING_ACCESS_TOKEN || '';
const A10S_TOKEN = process.env.A10S_TOKEN || '';
const WS_PATH = process.env.WS_PATH || '/storage';

if (!A10S_TOKEN) {
  throw new Error('Configure A10S_TOKEN no servidor da Nina.');
}

let socket;
let reconnectTimer;
let authStateStore;
let authStoreReady = false;
let startPromise = null;
let shutdownPromise = null;
let shuttingDown = false;

const pendingRequests = new Map();
const agentWaiters = [];
let activeAgent = null;

function tokenMatches(received) {
  if (typeof received !== 'string') return false;
  const expected = Buffer.from(A10S_TOKEN);
  const actual = Buffer.from(received);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function waitForAgent() {
  if (activeAgent?.readyState === WebSocket.OPEN) return Promise.resolve(activeAgent);
  return new Promise(resolve => agentWaiters.push({ resolve }));
}

function releaseAgentWaiters(ws) {
  while (agentWaiters.length) agentWaiters.shift().resolve(ws);
}

async function requestAgent(op, payload = {}) {
  for (;;) {
    const ws = await waitForAgent();
    if (ws.readyState !== WebSocket.OPEN) continue;
    const id = randomUUID();
    try {
      const response = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRequests.delete(id);
          reject(new Error('A10s storage request timed out'));
        }, 15000);
        pendingRequests.set(id, {
          ws,
          resolve: value => { clearTimeout(timer); resolve(value); },
          reject: error => { clearTimeout(timer); reject(error); }
        });
        ws.send(JSON.stringify({ kind: 'request', id, op, payload }), error => {
          if (!error) return;
          pendingRequests.delete(id);
          clearTimeout(timer);
          reject(error);
        });
      });
      if (!response.ok) throw new Error('A10s operation failed: ' + (response.error || op));
      return response.result;
    } catch (error) {
      if (error.message?.startsWith('A10s operation failed:')) throw error;
      logger.warn({ op, error: error.message }, 'A10s storage request interrupted; waiting for reconnection');
    }
  }
}

const remoteStore = new RemoteAuthStore(requestAgent);
const getAuthState = createSharedAuthStateLoader(() => remoteStore.load());
let connectionStatus = 'starting';
let pairingCodeGeneratedAt = null;
let pairingReady = false;
let pairingCode = null;
let pairingRequestInProgress = false;
let lastPairingRequestAt = 0;

const page = await readFile(new URL('./panel.html', import.meta.url), 'utf8');

async function sendCommandReply(sock, jid, content) {
  const delay = Math.floor(Math.random() * 201) + 600;
  await new Promise(resolve => setTimeout(resolve, delay));
  return sock.sendMessage(jid, content);
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

function isAuthorized(req) {
  const supplied = req.headers.authorization?.startsWith('Bearer ')
    ? req.headers.authorization.slice(7)
    : '';

  if (!pairingAccessToken || !supplied) return false;

  const expectedBuffer = Buffer.from(pairingAccessToken);
  const suppliedBuffer = Buffer.from(supplied);
  return expectedBuffer.length === suppliedBuffer.length &&
    timingSafeEqual(expectedBuffer, suppliedBuffer);
}

async function readJson(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 2048) throw new Error('Request body too large');
  }
  return JSON.parse(body || '{}');
}

const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;

  if (req.method === 'GET' && pathname === '/') {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer'
    });
    res.end(page);
    return;
  }

  if (req.method === 'GET' && (pathname === '/health' || pathname === '/ready' || pathname === '/status' || pathname === '/api/status')) {
    const storageConnected = Boolean(activeAgent && activeAgent.readyState === WebSocket.OPEN);
    if (pathname === '/health') {
      sendJson(res, 200, {
        ok: true,
        service: 'nina-bot',
        http: 'online',
        storage: storageConnected ? 'connected' : 'waiting',
        whatsapp: connectionStatus
      });
    } else if (pathname === '/ready') {
      const ready = storageConnected && connectionStatus === 'connected';
      sendJson(res, ready ? 200 : 503, {
        ready,
        storage: storageConnected,
        whatsapp: connectionStatus
      });
    } else {
      sendJson(res, 200, {
        whatsapp: connectionStatus,
        storage: storageConnected,
        pairingCodeGeneratedAt
      });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/pair') {
    if (!pairingAccessToken) {
      sendJson(res, 503, { error: 'Painel bloqueado: configure PAIRING_ACCESS_TOKEN nas variáveis do Hostless.' });
      return;
    }

    if (!isAuthorized(req)) {
      sendJson(res, 401, { error: 'Chave de acesso inválida.' });
      return;
    }

    if (connectionStatus === 'connected') {
      sendJson(res, 409, { error: 'O WhatsApp já está conectado.' });
      return;
    }

    if (!pairingReady || !socket) {
      sendJson(res, 409, { error: 'O WhatsApp ainda não está pronto para pareamento. Aguarde alguns segundos e tente novamente.' });
      return;
    }

    if (pairingCode) {
      sendJson(res, 200, { code: pairingCode });
      return;
    }

    if (pairingRequestInProgress) {
      sendJson(res, 409, { error: 'Já existe uma solicitação de pareamento em andamento.' });
      return;
    }

    if (Date.now() - lastPairingRequestAt < 30000) {
      sendJson(res, 429, { error: 'Aguarde 30 segundos antes de solicitar outro código.' });
      return;
    }

    let data;
    try {
      data = await readJson(req);
    } catch {
      sendJson(res, 400, { error: 'Corpo da solicitação inválido.' });
      return;
    }

    const phoneNumber = String(data.phoneNumber || '').replace(/\D/g, '');
    if (!/^\d{8,15}$/.test(phoneNumber)) {
      sendJson(res, 400, { error: 'Número inválido. Use apenas dígitos, com DDI e DDD.' });
      return;
    }

    pairingRequestInProgress = true;
    lastPairingRequestAt = Date.now();
    try {
      pairingCode = await socket.requestPairingCode(phoneNumber);
      pairingCodeGeneratedAt = new Date().toISOString();
      connectionStatus = 'pairing_code_ready';
      sendJson(res, 200, { code: pairingCode });
      logger.info('Código de pareamento solicitado pelo painel web.');
    } catch (error) {
      connectionStatus = 'pairing_code_error';
      sendJson(res, 502, { error: 'O WhatsApp não conseguiu gerar o código. Aguarde e tente novamente.' });
      logger.error(error, 'Falha ao gerar código de pareamento');
    } finally {
      pairingRequestInProgress = false;
    }
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
});

const webSocketServer = new WebSocketServer({ noServer: true });

server.on('upgrade', (request, socket, head) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  if (pathname !== WS_PATH) {
    socket.destroy();
    return;
  }
  webSocketServer.handleUpgrade(request, socket, head, ws => {
    webSocketServer.emit('connection', ws, request);
  });
});

webSocketServer.on('connection', ws => {
  let authenticated = false;
  const authTimer = setTimeout(() => {
    if (!authenticated) ws.close(4001, 'Authentication required');
  }, 10000);

  ws.on('message', raw => {
    let message;
    try { message = JSON.parse(raw.toString()); }
    catch { ws.close(4002, 'Invalid JSON'); return; }

    if (!authenticated) {
      if (message.kind !== 'auth' || message.role !== 'a10s-storage' || !tokenMatches(message.token)) {
        ws.close(4003, 'Unauthorized');
        return;
      }
      authenticated = true;
      clearTimeout(authTimer);
      if (activeAgent && activeAgent !== ws && activeAgent.readyState === WebSocket.OPEN) {
        activeAgent.close(4004, 'Replaced by a new A10s connection');
      }
      activeAgent = ws;
      ws.send(JSON.stringify({ kind: 'auth_ok' }));
      releaseAgentWaiters(ws);
      logger.info('A10s storage agent authenticated');
      return;
    }

    if (message.kind !== 'response' || typeof message.id !== 'string') return;
    const pending = pendingRequests.get(message.id);
    if (!pending || pending.ws !== ws) return;
    pendingRequests.delete(message.id);
    pending.resolve(message);
  });

  ws.on('close', () => {
    clearTimeout(authTimer);
    if (activeAgent === ws) {
      activeAgent = null;
      logger.warn('A10s storage agent disconnected');
    }
    for (const [id, pending] of pendingRequests) {
      if (pending.ws === ws) {
        pendingRequests.delete(id);
        pending.reject(new Error('A10s connection closed'));
      }
    }
  });

  ws.on('error', error => logger.warn({ error: error.message }, 'A10s WebSocket error'));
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
  if (startPromise) return startPromise;

  const startup = (async () => {
    try {
      connectionStatus = 'connecting';

      authStateStore = await getAuthState();
      if (shuttingDown) return;

      if (!authStoreReady) {
        await authStateStore.saveCreds();
        authStoreReady = true;
      }
      if (shuttingDown) return;

      const { state, saveCreds } = authStateStore;
      // Em uma sessão ainda não registrada, usa a versão anunciada pelo próprio WhatsApp Web.
      // fetchLatestBaileysVersion() pode retornar uma versão antiga no Baileys rc13,
      // que permite gerar o código, mas faz o WhatsApp rejeitar o vínculo.
      const versionInfo = state.creds.registered
        ? await fetchLatestBaileysVersion()
        : await fetchLatestWaWebVersion();
      const { version, isLatest } = versionInfo;
      logger.info({ version, isLatest, source: state.creds.registered ? 'baileys' : 'whatsapp-web' }, 'Versão do protocolo WhatsApp selecionada.');

      const sock = makeWASocket({
        auth: state,
        version,
        logger,
        printQRInTerminal: false,
        markOnlineOnConnect: false,
        syncFullHistory: false,
        // Alinhado ao Chiru: tolera inicializações e envios lentos sem timeout prematuro.
        connectTimeoutMs: 24 * 60 * 60 * 1000,
        // Dá mais margem às consultas do WhatsApp em conexões de alta latência.
        defaultQueryTimeoutMs: 120_000
      });

      socket = sock;

      sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;

        for (const message of messages) {
          if (!message.message || message.key.fromMe) continue;

          // Normalize wrapped WhatsApp messages (ephemeral, view-once, etc.)
          // before reading their text or captions.
          const content = normalizeMessageContent(message.message);
          const text = content?.conversation ||
            content?.extendedTextMessage?.text ||
            content?.imageMessage?.caption ||
            content?.videoMessage?.caption ||
            content?.documentMessage?.caption ||
            content?.buttonsResponseMessage?.selectedButtonId ||
            content?.listResponseMessage?.singleSelectReply?.selectedRowId ||
            content?.templateButtonReplyMessage?.selectedId ||
            '';

          if (text.trim().toLowerCase() !== '.ping') continue;

          const jid = message.key.remoteJid;
          if (!jid) continue;

          try {
            await sendCommandReply(sock, jid, {
              text: '🏓 Pong! Nina Bot está online.'
            });
            logger.info({ jid }, 'Comando .ping respondido.');
          } catch (error) {
            logger.error(error, 'Falha ao responder comando .ping');
          }
        }
      });

      sock.ev.on('creds.update', () => {
        saveCreds().catch(error => logger.error(error, 'Falha ao salvar credenciais no armazenamento do A10s'));
      });

      sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
        if (connection === 'connecting' && !state.creds.registered) {
          connectionStatus = 'connecting';
        }

        // Baileys emits qr only after receiving and acknowledging pair-device.
        // It is used only as an internal readiness signal; no QR is rendered or printed.
        if (isPairingReadyForPhoneCode(qr, state.creds.registered)) {
          pairingReady = true;
          connectionStatus = 'awaiting_pairing';
          logger.info('WhatsApp pronto para gerar código de pareamento.');
        }

        if (connection === 'open') {
          connectionStatus = 'connected';
          pairingReady = false;
          pairingCode = null;
          logger.info('WhatsApp conectado.');
        }

        if (connection === 'close') {
          connectionStatus = 'disconnected';
          pairingReady = false;
          pairingCode = null;

          const statusCode = lastDisconnect?.error?.output?.statusCode;
          const recoveryAction = getAuthRecoveryAction(statusCode, DisconnectReason.loggedOut);
          const loggedOut = recoveryAction === 'reset';
          const registered = state.creds.registered === true;

          logger.warn({
            statusCode,
            loggedOut,
            registered,
            disconnectError: lastDisconnect?.error?.message || null
          }, 'Conexão WhatsApp encerrada.');

          // DisconnectReason.loggedOut (401) invalida o estado de autenticação,
          // mesmo quando a tentativa inicial de pareamento ainda não foi registrada.
          if (recoveryAction === 'reconnect' && !shuttingDown) {
            clearTimeout(reconnectTimer);
            reconnectTimer = setTimeout(() => {
              startWhatsApp().catch(error => logger.error(error, 'Falha ao reconectar'));
            }, 5000);
          } else if (recoveryAction === 'reset' && !shuttingDown) {
            connectionStatus = 'resetting_auth';
            pairingCode = null;
            pairingCodeGeneratedAt = null;
            logger.warn('WhatsApp encerrou a sessão. Limpando somente a autenticação antiga para permitir novo pareamento.');

            clearTimeout(reconnectTimer);
            reconnectTimer = setTimeout(async () => {
              reconnectTimer = null;
              try {
                await authStateStore?.flushPendingWrites?.();
                await remoteStore.reset();
                authStateStore = null;
                authStoreReady = false;
                getAuthState.reset();
                socket = null;
                await startWhatsApp();
              } catch (error) {
                connectionStatus = 'error';
                logger.error(error, 'Falha ao preparar uma sessão limpa para novo pareamento');
                if (!shuttingDown) {
                  reconnectTimer = setTimeout(() => {
                    reconnectTimer = null;
                    startWhatsApp().catch(err => logger.error(err, 'Falha ao reiniciar após limpar autenticação'));
                  }, 10000);
                }
              }
            }, 1000);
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
  })();

  startPromise = startup;
  try {
    await startup;
  } finally {
    if (startPromise === startup) {
      startPromise = null;
    }
  }
}

async function shutdown(signal) {
  if (shutdownPromise) return shutdownPromise;

  shuttingDown = true;
  logger.info({ signal }, 'Encerrando Nina Bot...');
  clearTimeout(reconnectTimer);

  const forceExitTimer = setTimeout(() => {
    logger.fatal('Tempo limite atingido ao encerrar. Finalizando processo.');
    process.exit(1);
  }, 10000).unref();

  shutdownPromise = (async () => {
    if (startPromise) {
      try {
        await startPromise;
      } catch (error) {
        logger.error(error, 'Falha pendente durante inicialização no encerramento.');
      }
    }

    try {
      socket?.end(undefined);
    } catch (error) {
      logger.warn(error, 'Erro ao encerrar socket');
    }

    try {
      activeAgent?.close(1001, 'Nina Bot server shutting down');
      webSocketServer.close();
      await authStateStore?.flushPendingWrites?.();
      await remoteStore.flushPendingWrites();
      if (authStateStore) {
        logger.info({
          pendingWrites: authStateStore?.pendingWrites ?? remoteStore.pendingWrites
        }, 'Fila de autenticação drenada.');
      }
    } catch (error) {
      process.exitCode = 1;
      logger.error(error, 'Falha ao concluir gravações pendentes de autenticação.');
    }

    if (server.listening) {
      await new Promise(resolve => {
        server.close(error => {
          if (error) {
            process.exitCode = 1;
            logger.error(error, 'Falha ao fechar servidor HTTP.');
          }
          resolve();
        });
      });
    }
  })();

  try {
    await shutdownPromise;
  } finally {
    clearTimeout(forceExitTimer);
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

try {
  await startWhatsApp();
} catch (error) {
  logger.fatal(error, 'Não foi possível iniciar a aplicação');
  process.exitCode = 1;
}
