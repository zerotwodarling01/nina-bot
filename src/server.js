import http from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";
import { startNinaBot, requestPairingCode } from "./bot.js";

const PORT = Number(process.env.PORT || 3000);
const HOST = "0.0.0.0";
const A10S_TOKEN = process.env.A10S_TOKEN;
const PAIRING_ACCESS_TOKEN = process.env.PAIRING_ACCESS_TOKEN;
const PUBLIC_BASE_URL = "https://nina-bot.hostless.app";
const PAIRING_TIMEOUT_MS = 30_000;
const MAX_BODY_BYTES = 2_048;
const MAX_PENDING_PAIRINGS = 10;
const MAX_STORAGE_ENTRIES = 1_000;
const MAX_STORAGE_VALUE_BYTES = 256 * 1_024;
const MAX_STORAGE_TOTAL_BYTES = 4 * 1_024 * 1_024;

if (!A10S_TOKEN) {
  console.error("[Nina] A10S_TOKEN não foi configurado.");
  process.exit(1);
}

if (!PAIRING_ACCESS_TOKEN) {
  console.error("[Nina] PAIRING_ACCESS_TOKEN não foi configurado.");
  process.exit(1);
}

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error("[Nina] PORT inválida.");
  process.exit(1);
}

const memoryStore = new Map();
const memoryStoreSizes = new Map();
let memoryStoreTotalBytes = 0;
const pendingStorageWrites = new Map();
let authSnapshot = null;
let storageRevision = 0;
let botStarted = false;
let storageWriteQueue = Promise.resolve();
let activeA10sSocket = null;
const startedAt = Date.now();

function sendJson(response, statusCode, payload) {
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  response.end(JSON.stringify(payload));
}

function safeTokenEqual(suppliedToken, expectedToken) {
  if (typeof suppliedToken !== "string") return false;
  const supplied = Buffer.from(suppliedToken);
  const expected = Buffer.from(expectedToken);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function hasBearerToken(request, expectedToken) {
  const authorization = request.headers.authorization;
  if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) {
    return false;
  }
  return safeTokenEqual(authorization.slice(7), expectedToken);
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    let size = 0;
    let tooLarge = false;

    request.on("data", (chunk) => {
      if (tooLarge) return;

      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        reject(Object.assign(new Error("payload_too_large"), { statusCode: 413 }));
        return;
      }
      body += chunk.toString("utf8");
    });

    request.on("end", () => {
      if (tooLarge) return;

      try {
        resolve(JSON.parse(body || "{}"));
      } catch {
        reject(Object.assign(new Error("invalid_json"), { statusCode: 400 }));
      }
    });

    request.on("error", reject);
  });
}

function settlePairing(requestId, error, result, sourceSocket = null) {
  const pending = pendingPairings.get(requestId);
  if (!pending || (sourceSocket && pending.socket !== sourceSocket)) return;

  clearTimeout(pending.timeout);
  pendingPairings.delete(requestId);

  if (error) pending.reject(error);
  else pending.resolve(result);
}

function rejectPairingsForSocket(websocket, reason) {
  for (const [requestId, pending] of pendingPairings) {
    if (pending.socket === websocket) {
      settlePairing(requestId, new Error(reason));
    }
  }
}

const loginPage = String.raw`<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="theme-color" content="#100d19">
  <title>Nina Bot | Login</title>
  <style>
    :root{color-scheme:dark;font-family:Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
    *{box-sizing:border-box}
    body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:radial-gradient(ellipse at 15% 10%,#44264e 0,transparent 42%),radial-gradient(ellipse at 90% 90%,#242c56 0,transparent 42%),#100d19;color:#f8f4ff}
    .panel{width:min(100%,440px);padding:34px;border:1px solid #ffffff20;border-radius:24px;background:#191522eF;box-shadow:0 24px 80px #0008;backdrop-filter:blur(18px)}
    .mark{width:54px;height:54px;display:grid;place-items:center;border-radius:18px;background:linear-gradient(135deg,#f2a5dc,#a98cff);color:#24172d;font-size:27px;font-weight:900}
    h1{margin:20px 0 6px;font-size:30px;letter-spacing:-1px}
    .sub{margin:0 0 28px;color:#bdb3ca;line-height:1.5}
    label{display:block;margin:17px 0 8px;color:#e8dff0;font-size:13px;font-weight:650}
    input{width:100%;padding:14px 15px;border:1px solid #ffffff25;border-radius:12px;outline:none;background:#100d19;color:#fff;font-size:15px}
    input:focus{border-color:#d99bd6;box-shadow:0 0 0 3px #d99bd622}
    button{width:100%;margin-top:22px;padding:15px;border:0;border-radius:12px;background:linear-gradient(100deg,#efa6d8,#b8a1ff);color:#21152b;font-size:15px;font-weight:800;cursor:pointer}
    button:disabled{opacity:.55;cursor:wait}
    .status{display:none;margin-top:18px;padding:13px;border-radius:12px;background:#ffffff0c;color:#ded4e8;font-size:13px;line-height:1.5;overflow-wrap:anywhere}
    .status.show{display:block}.status.error{border:1px solid #ff879055;color:#ffb4bc}.status.success{border:1px solid #a7e6c455;color:#b9f3d0}
    .code{display:block;margin-top:8px;font-size:25px;font-weight:850;letter-spacing:5px;color:#fff;text-align:center}
    .foot{margin:22px 0 0;text-align:center;color:#8f849b;font-size:11px}
  </style>
</head>
<body>
  <main class="panel">
    <div class="mark">N</div>
    <h1>Nina Bot</h1>
    <p class="sub">Acesse o painel e gere seu código de pareamento do WhatsApp.</p>
    <form id="login-form">
      <label for="access-token">Token de acesso</label>
      <input id="access-token" type="password" autocomplete="off" placeholder="Seu token de acesso" required>
      <label for="phone">Número do WhatsApp</label>
      <input id="phone" type="tel" inputmode="numeric" autocomplete="tel" placeholder="Ex.: 5598999999999" maxlength="20" required>
      <button id="submit" type="submit">Gerar código de pareamento</button>
    </form>
    <div id="status" class="status" role="status" aria-live="polite"></div>
    <p class="foot">Conexão segura • Nina Bot</p>
  </main>
  <script>
    const API_BASE_URL = "https://nina-bot.hostless.app";
    const form = document.getElementById("login-form");
    const button = document.getElementById("submit");
    const statusBox = document.getElementById("status");

    function showStatus(message, type) {
      statusBox.className = "status show " + (type || "");
      statusBox.textContent = message;
    }

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const token = document.getElementById("access-token").value.trim();
      const phoneNumber = document.getElementById("phone").value.replace(/\D/g, "");

      if (!/^\d{8,15}$/.test(phoneNumber)) {
        showStatus("Informe o número com DDI e DDD, usando somente números.", "error");
        return;
      }

      button.disabled = true;
      button.textContent = "Solicitando código...";
      showStatus("Aguardando resposta do A10s...", "");

      try {
        const response = await fetch(API_BASE_URL + "/api/pairing/request", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "authorization": "Bearer " + token
          },
          body: JSON.stringify({ phoneNumber })
        });
        const result = await response.json().catch(() => ({}));

        if (!response.ok) {
          const messages = {
            unauthorized: "Token de acesso inválido.",
            a10s_offline: "O A10s está desconectado do servidor.",\n            whatsapp_offline: "O WhatsApp ainda não está pronto. Aguarde a conexão com o A10s.",
            pairing_timeout: "O A10s não respondeu a tempo. Tente novamente.",
            pairing_failed: "Não foi possível gerar o código de pareamento.",
            too_many_pairing_requests: "Muitas solicitações simultâneas. Aguarde um pouco e tente novamente."
          };
          throw new Error(messages[result.error] || "Falha ao solicitar o código.");
        }

        statusBox.className = "status show success";
        statusBox.textContent = "Código de pareamento:";
        const code = document.createElement("strong");
        code.className = "code";
        code.textContent = result.code;
        statusBox.appendChild(code);
      } catch (error) {
        showStatus(error.message || "Erro de conexão com o servidor.", "error");
      } finally {
        button.disabled = false;
        button.textContent = "Gerar código de pareamento";
      }
    });
  </script>
</body>
</html>`;

const server = http.createServer(async (request, response) => {
  const pathname = new URL(request.url || "/", PUBLIC_BASE_URL).pathname;

  if (request.method === "GET" && (pathname === "/" || pathname === "/login")) {
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self' https://nina-bot.hostless.app; base-uri 'none'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer"
    });
    response.end(loginPage);
    return;
  }

  if (request.method === "GET" && pathname === "/health") {
    return sendJson(response, 200, {
      ok: true,
      service: "nina-bot",
      a10sConnected: Boolean(activeA10sSocket && activeA10sSocket.readyState === WebSocket.OPEN),
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000)
    });
  }

  if (request.method === "POST" && pathname === "/api/pairing/request") {
    if (!hasBearerToken(request, PAIRING_ACCESS_TOKEN)) {
      return sendJson(response, 401, { ok: false, error: "unauthorized" });
    }

    let payload;
    try {
      payload = await readJsonBody(request);
    } catch (error) {
      return sendJson(response, error.statusCode || 400, {
        ok: false,
        error: error.message === "payload_too_large" ? "payload_too_large" : "invalid_json"
      });
    }

    const phoneNumber = payload && typeof payload === "object" && !Array.isArray(payload)
      && typeof payload.phoneNumber === "string"
      ? payload.phoneNumber.replace(/\\D/g, "")
      : "";

    if (!/^\\d{8,15}$/.test(phoneNumber)) {
      return sendJson(response, 400, { ok: false, error: "invalid_phone_number" });
    }

    try {
      const code = await requestPairingCode(phoneNumber);
      return sendJson(response, 200, { ok: true, code });
    } catch (error) {
      const unavailable = error.message === "whatsapp_offline";
      const alreadyRegistered = error.message === "already_registered";
      return sendJson(response, unavailable ? 503 : 502, {
        ok: false,
        error: unavailable ? "whatsapp_offline" : alreadyRegistered ? "already_registered" : "pairing_failed"
      });
    }
  }

  return sendJson(response, 404, { ok: false, error: "not_found" });
});

function sendA10s(websocket, payload) {
  if (!websocket || websocket.readyState !== WebSocket.OPEN) return false;
  websocket.send(JSON.stringify(payload));
  return true;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function applySnapshotChanges(changes) {
  if (!authSnapshot) authSnapshot = { version: 1, creds: null, keys: {} };
  if (!authSnapshot.keys) authSnapshot.keys = {};
  for (const change of changes) {
    if (change.scope === "creds" && change.op === "set") {
      authSnapshot.creds = change.value;
      continue;
    }
    if (change.scope !== "keys") continue;
    if (!authSnapshot.keys[change.type]) authSnapshot.keys[change.type] = {};
    if (change.op === "delete") {
      delete authSnapshot.keys[change.type][change.id];
      if (Object.keys(authSnapshot.keys[change.type]).length === 0) delete authSnapshot.keys[change.type];
    } else if (change.op === "set") {
      authSnapshot.keys[change.type][change.id] = change.value;
    }
  }
}

function makeSnapshotDiff(remoteState, localState) {
  const changes = [];
  if (JSON.stringify(remoteState?.creds ?? null) !== JSON.stringify(localState?.creds ?? null) && localState?.creds) {
    changes.push({ op: "set", scope: "creds", value: localState.creds });
  }
  const remoteKeys = remoteState?.keys || {};
  const localKeys = localState?.keys || {};
  for (const type of new Set([...Object.keys(remoteKeys), ...Object.keys(localKeys)])) {
    const before = remoteKeys[type] || {};
    const after = localKeys[type] || {};
    for (const id of Object.keys(before)) {
      if (!Object.hasOwn(after, id)) changes.push({ op: "delete", scope: "keys", type, id });
    }
    for (const [id, value] of Object.entries(after)) {
      if (JSON.stringify(before[id]) !== JSON.stringify(value)) {
        changes.push({ op: "set", scope: "keys", type, id, value });
      }
    }
  }
  return changes;
}

function persistChanges(changes) {
  storageWriteQueue = storageWriteQueue.catch(() => {}).then(async () => {
    applySnapshotChanges(changes);
    const websocket = activeA10sSocket;
    if (!websocket || websocket.readyState !== WebSocket.OPEN) return;

    const id = randomUUID();
    const revision = ++storageRevision;
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pendingStorageWrites.delete(id);
        reject(new Error("a10s_storage_timeout"));
      }, 20_000);
      pendingStorageWrites.set(id, { resolve, reject, timeout, socket: websocket });
      if (!sendA10s(websocket, { type: "storage:patch", id, revision, changes })) {
        clearTimeout(timeout);
        pendingStorageWrites.delete(id);
        reject(new Error("a10s_disconnected"));
      }
    });
  });
  return storageWriteQueue;
}

function rejectStorageWrites(websocket, reason) {
  for (const [id, pending] of pendingStorageWrites) {
    if (pending.socket !== websocket) continue;
    clearTimeout(pending.timeout);
    pendingStorageWrites.delete(id);
    pending.reject(new Error(reason));
  }
}

const websocketServer = new WebSocketServer({
  noServer: true,
  maxPayload: 8 * 1024 * 1024
});

server.on("upgrade", (request, socket, head) => {
  const pathname = new URL(request.url || "/", PUBLIC_BASE_URL).pathname;
  if (pathname !== "/a10s") {
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  websocketServer.handleUpgrade(request, socket, head, (websocket) => {
    websocketServer.emit("connection", websocket, request);
  });
});

websocketServer.on("connection", (websocket) => {
  let authenticated = false;
  let receivedSnapshot = false;
  const authTimeout = setTimeout(() => {
    if (!authenticated) websocket.close(4003, "authentication timeout");
  }, 10_000);

  websocket.on("message", async (rawMessage) => {
    let message;
    try {
      message = JSON.parse(rawMessage.toString());
    } catch {
      sendA10s(websocket, { type: "error", code: "invalid_json" });
      return;
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      sendA10s(websocket, { type: "error", code: "invalid_message" });
      return;
    }

    if (!authenticated) {
      if (message.type !== "auth" || !safeTokenEqual(message.token, A10S_TOKEN) ||
          message.client !== "a10s-auth-local-zap" || message.protocol !== 1) {
        sendA10s(websocket, { type: "auth:error" });
        websocket.close(4003, "authentication failed");
        return;
      }
      clearTimeout(authTimeout);
      authenticated = true;
      if (activeA10sSocket && activeA10sSocket !== websocket) {
        rejectStorageWrites(activeA10sSocket, "a10s_replaced");
        activeA10sSocket.close(4001, "Replaced by a newer A10s connection");
      }
      activeA10sSocket = websocket;
      console.log("[Nina] A10s autenticado.");
      sendA10s(websocket, { type: "auth:ok" });
      return;
    }

    if (websocket !== activeA10sSocket) return;

    if (message.type === "storage:snapshot") {
      if (receivedSnapshot || !message.state || typeof message.state !== "object" ||
          !message.state.keys || typeof message.state.keys !== "object" ||
          !Number.isSafeInteger(message.revision) || message.revision < 0) {
        sendA10s(websocket, { type: "error", code: "invalid_snapshot" });
        websocket.close(4002, "invalid snapshot");
        return;
      }
      receivedSnapshot = true;
      const remoteState = cloneJson(message.state);
      storageRevision = Math.max(storageRevision, message.revision);

      try {
        if (!botStarted) {
          authSnapshot = remoteState;
          await startNinaBot({ snapshot: authSnapshot, persistChanges });
          botStarted = true;
        } else {
          const differences = makeSnapshotDiff(remoteState, authSnapshot);
          if (differences.length) await persistChanges(differences);
        }
        sendA10s(websocket, { type: "storage:ready", revision: storageRevision });
        console.log("[Nina] Keys sincronizadas; bot inicializado.");
      } catch (error) {
        console.error("[Nina] Falha ao iniciar/sincronizar o bot:", error.message);
        sendA10s(websocket, { type: "error", code: "storage_sync_failed" });
      }
      return;
    }

    if (message.type === "storage:ack") {
      const pending = typeof message.id === "string" ? pendingStorageWrites.get(message.id) : null;
      if (!pending || pending.socket !== websocket) return;
      clearTimeout(pending.timeout);
      pendingStorageWrites.delete(message.id);
      if (Number.isSafeInteger(message.revision) && message.revision >= 0) {
        storageRevision = Math.max(storageRevision, message.revision);
      }
      pending.resolve();
      return;
    }

    if (message.type === "agent:pong") return;
    if (message.type === "storage:request_snapshot") {
      sendA10s(websocket, {
        type: "storage:snapshot",
        revision: storageRevision,
        state: authSnapshot || { version: 1, creds: null, keys: {} }
      });
      return;
    }

    sendA10s(websocket, { type: "error", code: "unknown_message_type" });
  });

  websocket.on("close", () => {
    clearTimeout(authTimeout);
    rejectStorageWrites(websocket, "a10s_disconnected");
    if (activeA10sSocket === websocket) activeA10sSocket = null;
    console.log("[Nina] A10s desconectado.");
  });

  websocket.on("error", () => {
    rejectStorageWrites(websocket, "a10s_socket_error");
    console.error("[Nina] Erro na conexão WebSocket do A10s.");
  });
});

server.listen(PORT, HOST, () => {
  console.log("[Nina] Servidor ativo em " + HOST + ":" + PORT);
  console.log("[Nina] Painel: " + PUBLIC_BASE_URL + "/");
  console.log("[Nina] Health check: " + PUBLIC_BASE_URL + "/health");
  console.log("[Nina] WebSocket do A10s: wss://nina-bot.hostless.app/a10s");
});
