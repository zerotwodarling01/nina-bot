import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";

const PORT = Number(process.env.PORT || 3000);
const HOST = "0.0.0.0";
const A10S_TOKEN = process.env.A10S_TOKEN;

if (!A10S_TOKEN) {
  console.error("[Nina] A10S_TOKEN não foi configurado.");
  process.exit(1);
}

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error("[Nina] PORT inválida.");
  process.exit(1);
}

const memoryStore = new Map();
let activeA10sSocket = null;
const startedAt = Date.now();

function sendJson(response, statusCode, payload) {
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  response.end(JSON.stringify(payload));
}

function isAuthorized(request) {
  const authorization = request.headers.authorization;

  if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) {
    return false;
  }

  const supplied = Buffer.from(authorization.slice(7));
  const expected = Buffer.from(A10S_TOKEN);

  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

const server = http.createServer((request, response) => {
  if (request.method === "GET" && request.url === "/health") {
    return sendJson(response, 200, {
      ok: true,
      service: "nina-bot",
      a10sConnected: Boolean(
        activeA10sSocket && activeA10sSocket.readyState === WebSocket.OPEN
      ),
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000)
    });
  }

  return sendJson(response, 404, { ok: false, error: "not_found" });
});

const websocketServer = new WebSocketServer({
  noServer: true,
  maxPayload: 1024 * 1024
});

server.on("upgrade", (request, socket, head) => {
  const pathname = new URL(request.url || "/", "http://localhost").pathname;

  if (pathname !== "/a10s") {
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }

  if (!isAuthorized(request)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }

  websocketServer.handleUpgrade(request, socket, head, (websocket) => {
    websocketServer.emit("connection", websocket, request);
  });
});

websocketServer.on("connection", (websocket) => {
  if (activeA10sSocket && activeA10sSocket !== websocket) {
    activeA10sSocket.close(4001, "Replaced by a newer A10s connection");
  }

  activeA10sSocket = websocket;
  console.log("[Nina] A10s conectado.");

  websocket.send(JSON.stringify({ type: "server:ready", protocol: 1 }));

  websocket.on("message", (rawMessage) => {
    let message;

    try {
      message = JSON.parse(rawMessage.toString());
    } catch {
      websocket.send(JSON.stringify({ type: "error", code: "invalid_json" }));
      return;
    }

    if (!message || typeof message !== "object" || Array.isArray(message)) {
      websocket.send(JSON.stringify({ type: "error", code: "invalid_message" }));
      return;
    }

    const requestId = message.requestId ?? null;

    if (message.type === "storage:set") {
      if (typeof message.key !== "string" || message.key.length === 0 || message.key.length > 256) {
        websocket.send(JSON.stringify({ type: "error", code: "invalid_key", requestId }));
        return;
      }

      memoryStore.set(message.key, message.value);
      websocket.send(JSON.stringify({
        type: "storage:stored",
        key: message.key,
        requestId
      }));
      return;
    }

    if (message.type === "storage:get") {
      if (typeof message.key !== "string" || message.key.length === 0 || message.key.length > 256) {
        websocket.send(JSON.stringify({ type: "error", code: "invalid_key", requestId }));
        return;
      }

      const exists = memoryStore.has(message.key);
      websocket.send(JSON.stringify({
        type: "storage:value",
        key: message.key,
        exists,
        value: exists ? memoryStore.get(message.key) : null,
        requestId
      }));
      return;
    }

    if (message.type === "storage:delete") {
      if (typeof message.key !== "string" || message.key.length === 0 || message.key.length > 256) {
        websocket.send(JSON.stringify({ type: "error", code: "invalid_key", requestId }));
        return;
      }

      const deleted = memoryStore.delete(message.key);
      websocket.send(JSON.stringify({
        type: "storage:deleted",
        key: message.key,
        deleted,
        requestId
      }));
      return;
    }

    websocket.send(JSON.stringify({
      type: "error",
      code: "unknown_message_type",
      requestId
    }));
  });

  websocket.on("close", () => {
    if (activeA10sSocket === websocket) activeA10sSocket = null;
    console.log("[Nina] A10s desconectado.");
  });

  websocket.on("error", () => {
    console.error("[Nina] Erro na conexão WebSocket do A10s.");
  });
});

server.listen(PORT, HOST, () => {
  console.log("[Nina] Servidor ativo em " + HOST + ":" + PORT);
  console.log("[Nina] Health check: /health");
  console.log("[Nina] WebSocket do A10s: /a10s");
});
