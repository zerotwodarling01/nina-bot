import 'dotenv/config';
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import makeWASocket, { DisconnectReason } from '@whiskeysockets/baileys';
import pino from 'pino';
import { connectDatabase } from './database.js';
import { useTursoAuthState } from './auth-state.js';

const logger = pino({ level: process.env.LOG_LEVEL || 'info' });
const initialHttpPort = Number(process.env.HTTP_PORT || 8080);
const pairingAccessToken = process.env.PAIRING_ACCESS_TOKEN || '';

let socket;
let reconnectTimer;
let shuttingDown = false;
let connectionStatus = 'starting';
let pairingCodeGeneratedAt = null;
let pairingReady = false;
let pairingCode = null;
let pairingRequestInProgress = false;
let lastPairingRequestAt = 0;

const page = \`<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#11111b">
  <title>Nina Bot | Conectar WhatsApp</title>
  <style>
    *{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#11111b;color:#f5f3ff;font:16px system-ui,sans-serif}
    main{width:min(100%,440px);padding:28px;border:1px solid #343044;border-radius:22px;background:#1b1927;box-shadow:0 20px 70px #0006}
    h1{margin:0 0 8px;font-size:27px}p{color:#b9b4c9;line-height:1.5}.tag{color:#e8a8ff;font-size:13px;font-weight:700;letter-spacing:.12em;text-transform:uppercase}
    label{display:block;margin:18px 0 7px;color:#d9d4e7;font-size:14px}input{width:100%;padding:14px;border:1px solid #49435c;border-radius:12px;background:#11101a;color:white;font:inherit;outline:none}input:focus{border-color:#d58cff}
    button{width:100%;margin-top:16px;padding:14px;border:0;border-radius:12px;background:#d58cff;color:#21142b;font:700 16px system-ui;cursor:pointer}button:disabled{opacity:.55;cursor:wait}
    #message{min-height:24px;margin-top:16px;font-size:14px;color:#d9d4e7}.code{display:none;margin-top:18px;padding:18px;border:1px dashed #d58cff;border-radius:14px;text-align:center}
    .code strong{display:block;margin:8px 0;font:700 30px ui-monospace,monospace;letter-spacing:.16em;color:#f0caff}.hint{font-size:13px;color:#aaa3bd}
    .status{display:flex;align-items:center;gap:8px;margin-top:20px;font-size:13px;color:#aaa3bd}.dot{width:8px;height:8px;border-radius:50%;background:#e6b65c}
  </style>
</head>
<body>
  <main>
    <div class="tag">Nina Bot</div>
    <h1>Conectar WhatsApp</h1>
    <p>Informe seu número para gerar o código de pareamento. Depois, digite o código no WhatsApp em <b>Dispositivos conectados</b>.</p>
    <label for="token">Chave de acesso do painel</label>
    <input id="token" type="password" autocomplete="off" placeholder="Chave configurada no Hostless">
    <label for="phone">Número com DDI e DDD</label>
    <input id="phone" type="tel" inputmode="numeric" autocomplete="tel" placeholder="Ex.: 5511999999999">
    <button id="connect">Gerar código de pareamento</button>
    <div id="message" role="status"></div>
    <div class="code" id="codeBox">
      <div class="hint">SEU CÓDIGO DE PAREAMENTO</div>
      <strong id="code"></strong>
      <div class="hint">WhatsApp → Dispositivos conectados → Conectar dispositivo → Conectar com número de telefone</div>
    </div>
    <div class="status"><span class="dot" id="dot"></span><span id="status">Verificando conexão...</span></div>
  </main>
  <script>
    const token=document.getElementById('token');
    const phone=document.getElementById('phone');
    const button=document.getElementById('connect');
    const message=document.getElementById('message');
    const codeBox=document.getElementById('codeBox');
    const codeText=document.getElementById('code');
    const statusText=document.getElementById('status');
    const dot=document.getElementById('dot');
    const labels={starting:'Iniciando bot...',connecting:'Aguardando WhatsApp...',awaiting_pairing:'Aguardando número para pareamento',pairing_code_ready:'Código gerado. Aguardando confirmação no WhatsApp.',connected:'WhatsApp conectado ✓',disconnected:'WhatsApp desconectado',error:'Erro ao iniciar WhatsApp',pairing_code_error:'Falha ao gerar código'};
    async function refreshStatus(){
      try{
        const response=await fetch('/api/status',{cache:'no-store'});
        const data=await response.json();
        statusText.textContent=labels[data.whatsapp]||data.whatsapp;
        dot.style.background=data.whatsapp==='connected'?'#65d69a':'#e6b65c';
        if(data.whatsapp==='connected'){codeBox.style.display='none';button.disabled=true;button.textContent='WhatsApp conectado';}
      }catch{statusText.textContent='Não foi possível consultar o status.';}
    }
    button.addEventListener('click',async()=>{
      const accessToken=token.value.trim();
      const number=phone.value.replace(/\\D/g,'');
      if(!accessToken){message.textContent='Informe a chave de acesso do painel.';return;}
      if(!/^\\d{8,15}$/.test(number)){message.textContent='Confira o número. Use DDI + DDD + número.';return;}
      button.disabled=true;message.textContent='Solicitando código...';codeBox.style.display='none';
      try{
        const response=await fetch('/api/pair',{method:'POST',headers:{'content-type':'application/json','authorization':'Bearer '+accessToken},body:JSON.stringify({phoneNumber:number})});
        const data=await response.json();
        if(!response.ok)throw new Error(data.error||'Não foi possível gerar o código.');
        codeText.textContent=data.code;
        codeBox.style.display='block';
        message.textContent='Código pronto! Use-o no WhatsApp.';
        await refreshStatus();
      }catch(error){message.textContent=error.message;}
      finally{button.disabled=false;}
    });
    refreshStatus();
    setInterval(refreshStatus,5000);
  </script>
</body>
</html>\`;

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

  if (req.method === 'GET' && (pathname === '/health' || pathname === '/status' || pathname === '/api/status')) {
    if (pathname === '/health') {
      sendJson(res, 200, {
        ok: true,
        service: 'nina-bot',
        http: 'online',
        whatsapp: connectionStatus
      });
    } else {
      sendJson(res, 200, {
        whatsapp: connectionStatus,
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

    const phoneNumber = String(data.phoneNumber || '').replace(/\\D/g, '');
    if (!/^\\d{8,15}$/.test(phoneNumber)) {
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

    sock.ev.on('creds.update', () => {
      saveCreds().catch(error => logger.error(error, 'Falha ao salvar credenciais no Turso'));
    });

    sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      if (qr && !state.creds.registered) {
        pairingReady = true;
        if (connectionStatus === 'connecting') connectionStatus = 'awaiting_pairing';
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
