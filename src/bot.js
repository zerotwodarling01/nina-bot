import makeWASocket, { Browsers, BufferJSON, fetchLatestWaWebVersion, initAuthCreds, proto } from "@whiskeysockets/baileys";
import pino from "pino";

let activeSocket = null;
let activeCreds = null;

function decode(value) {
  return JSON.parse(JSON.stringify(value), BufferJSON.reviver);
}

function encode(value) {
  return JSON.parse(JSON.stringify(value, BufferJSON.replacer));
}

function extractText(message) {
  let current = message;
  for (let depth = 0; depth < 6 && current; depth += 1) {
    if (typeof current.conversation === "string") return current.conversation;
    if (typeof current.extendedTextMessage?.text === "string") return current.extendedTextMessage.text;
    current =
      current.ephemeralMessage?.message ||
      current.viewOnceMessage?.message ||
      current.viewOnceMessageV2?.message ||
      current.documentWithCaptionMessage?.message ||
      null;
  }
  return "";
}

export async function startNinaBot({ snapshot, persistChanges }) {
  if (activeSocket) return activeSocket;

  const restored = decode(snapshot || {});
  const creds = restored.creds || initAuthCreds();
  const keyData = restored.keys && typeof restored.keys === "object" ? restored.keys : {};
  const logger = pino({ level: process.env.LOG_LEVEL || "silent" });
  const latest = await fetchLatestWaWebVersion();
  const version = latest.version;
  if (!Array.isArray(version) || version.length !== 3 || version.some((part) => !Number.isInteger(part))) {
    throw new Error("versão do WhatsApp Web inválida");
  }
  console.log(`[Nina] WhatsApp Web atual: ${version.join(".")}`);
  activeCreds = creds;

  const keys = {
    get: async (type, ids) => {
      const result = {};
      for (const id of ids) {
        let value = keyData[type]?.[id];
        if (type === "app-state-sync-key" && value) {
          value = proto.Message.AppStateSyncKeyData.create(value);
        }
        result[id] = value;
      }
      return result;
    },
    set: async (data) => {
      const changes = [];
      for (const [type, entries] of Object.entries(data || {})) {
        for (const [id, value] of Object.entries(entries || {})) {
          if (value == null) {
            if (keyData[type]) {
              delete keyData[type][id];
              if (Object.keys(keyData[type]).length === 0) delete keyData[type];
            }
            changes.push({ op: "delete", scope: "keys", type, id });
          } else {
            if (!keyData[type]) keyData[type] = {};
            keyData[type][id] = value;
            changes.push({ op: "set", scope: "keys", type, id, value: encode(value) });
          }
        }
      }
      if (changes.length) await persistChanges(changes);
    }
  };

  if (!restored.creds) {
    await persistChanges([{ op: "set", scope: "creds", value: encode(creds) }]);
  }

  const buildSocket = () => {
    console.log(`[Nina] usando WhatsApp Web: ${version.join(".")}`);

    const socket = makeWASocket({
      auth: { creds, keys },
      version,
      logger,
      browser: Browsers.ubuntu("Chrome"),
      printQRInTerminal: false,
      syncFullHistory: false,
      markOnlineOnConnect: false
    });

    activeSocket = socket;

    socket.ev.on("creds.update", (update) => {
      Object.assign(creds, update);
      void persistChanges([{ op: "set", scope: "creds", value: encode(creds) }])
        .catch((error) => console.error("[Nina] Falha ao sincronizar credenciais com A10s:", error.message));
    });

    socket.ev.on("connection.update", ({ connection, lastDisconnect }) => {
      if (connection === "open") console.log("[Nina] WhatsApp conectado.");
      if (connection !== "close") return;

      const disconnectError = lastDisconnect?.error;
      const statusCode = disconnectError?.output?.statusCode;
      const disconnectMessage = disconnectError?.message || "motivo não informado";
      console.log(
        `[Nina] Conexão WhatsApp encerrada. Código: ${statusCode ?? "desconhecido"}. Motivo: ${disconnectMessage}`
      );
      if (activeSocket === socket) activeSocket = null;
      if (statusCode === 401) {
        console.error("[Nina] Sessão desconectada. É necessário parear novamente.");
        return;
      }

      const retryDelay = statusCode === 405 ? 30_000 : 3000;
      const retry = setTimeout(() => {
        if (!activeSocket) void buildSocket();
      }, retryDelay);
      retry.unref?.();
    });

    socket.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;
      for (const message of messages || []) {
        if (!message?.message || message.key?.fromMe || !message.key?.remoteJid) continue;
        if (extractText(message.message).trim().toLowerCase() !== ".ping") continue;
        try {
          await socket.sendMessage(
            message.key.remoteJid,
            { text: "Pong! 🩷" },
            { quoted: message }
          );
        } catch (error) {
          console.error("[Nina] Falha ao responder .ping:", error.message);
        }
      }
    });

    return socket;
  };

  return buildSocket();
}

export async function requestPairingCode(phoneNumber) {
  if (!activeSocket) throw new Error("whatsapp_offline");
  if (activeCreds?.registered) throw new Error("already_registered");
  return activeSocket.requestPairingCode(phoneNumber);
}
