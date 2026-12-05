import makeWASocket, { Browsers, fetchLatestWaWebVersion } from "@whiskeysockets/baileys";
import pino from "pino";

let activeSocket = null;
let activeCreds = null;
let reconnectTimer = null;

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

export async function startNinaBot(authState) {
  if (activeSocket) return activeSocket;

  const logger = pino({ level: process.env.LOG_LEVEL || "silent" });
  const latest = await fetchLatestWaWebVersion();
  const version = latest.version;
  if (!Array.isArray(version) || version.length !== 3 ||
      version.some((part) => !Number.isInteger(part))) {
    throw new Error("Versão do WhatsApp Web inválida.");
  }

  const { state, saveCreds } = authState;
  activeCreds = state.creds;
  console.log(`[Nina] WhatsApp Web ${version.join(".")}`);

  const socket = makeWASocket({
    auth: state,
    version,
    logger,
    browser: Browsers.ubuntu("Chrome"),
    printQRInTerminal: false,
    syncFullHistory: false,
    markOnlineOnConnect: false
  });

  activeSocket = socket;
  socket.ev.on("creds.update", () => {
    void saveCreds().catch((error) =>
      console.error("[Nina] Falha ao salvar credenciais:", error.message)
    );
  });

  socket.ev.on("connection.update", ({ connection, lastDisconnect }) => {
    if (connection === "open") console.log("[Nina] WhatsApp conectado.");
    if (connection !== "close") return;

    const statusCode = lastDisconnect?.error?.output?.statusCode;
    const reason = lastDisconnect?.error?.message || "motivo não informado";
    console.log(`[Nina] Conexão encerrada. Código: ${statusCode ?? "?"}. Motivo: ${reason}`);

    if (activeSocket === socket) activeSocket = null;
    if (statusCode === 401) {
      console.error("[Nina] Sessão desconectada. Faça um novo pareamento pelo navegador.");
      return;
    }

    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void startNinaBot(authState).catch((error) =>
        console.error("[Nina] Falha ao reconectar:", error.message)
      );
    }, statusCode === 405 ? 30_000 : 3000);
    reconnectTimer.unref?.();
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
}

export async function requestPairingCode(phoneNumber) {
  if (!activeSocket) throw new Error("whatsapp_offline");
  if (activeCreds?.registered) throw new Error("already_registered");
  return activeSocket.requestPairingCode(phoneNumber);
}

export function getBotStatus() {
  return {
    connected: Boolean(activeSocket?.user),
    pairingAvailable: Boolean(activeSocket && !activeCreds?.registered)
  };
}
