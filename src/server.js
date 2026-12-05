import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { requestPairingCode, getBotStatus } from "./bot.js";

const PORT = Number(process.env.PORT || 8000);
const HOST = "0.0.0.0";
const PAIRING_ACCESS_TOKEN = process.env.PAIRING_ACCESS_TOKEN;
const MAX_BODY_BYTES = 2048;
const startedAt = Date.now();

if (!PAIRING_ACCESS_TOKEN || PAIRING_ACCESS_TOKEN.length < 24) {
  throw new Error("PAIRING_ACCESS_TOKEN precisa ter pelo menos 24 caracteres.");
}
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error("PORT inválida.");
}

function sendJson(response, statusCode, payload) {
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  response.end(JSON.stringify(payload));
}

function tokenMatches(request) {
  const header = request.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(header.slice(7));
  const expected = Buffer.from(PAIRING_ACCESS_TOKEN);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("payload_too_large"), { statusCode: 413 }));
        request.destroy();
        return;
      }
      body += chunk.toString("utf8");
    });
    request.on("end", () => {
      try {
        resolve(JSON.parse(body || "{}"));
      } catch {
        reject(Object.assign(new Error("invalid_json"), { statusCode: 400 }));
      }
    });
    request.on("error", reject);
  });
}

const pairingPage = `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#f5e9f4">
<title>Nina Bot | Conectar WhatsApp</title>
<style>
:root{color-scheme:light;--pink:#d85b9b;--ink:#292333;--muted:#746d7b;--line:#eadde8}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:radial-gradient(circle at 15% 10%,#ffe3f1,transparent 38%),radial-gradient(circle at 90% 90%,#e9e2ff,transparent 38%),#faf7fb;font:16px system-ui,-apple-system,sans-serif;color:var(--ink)}
main{width:min(100%,440px);background:#fff;border:1px solid var(--line);border-radius:24px;padding:30px;box-shadow:0 18px 60px #4a294014}
.logo{width:54px;height:54px;border-radius:18px;background:#fce7f2;display:grid;place-items:center;font-size:27px;margin-bottom:18px}
h1{font-size:25px;margin:0 0 8px}p{color:var(--muted);line-height:1.5;margin:0 0 22px}
label{display:block;font-size:13px;font-weight:700;margin:16px 0 7px}
input{width:100%;border:1px solid var(--line);border-radius:12px;padding:13px 14px;font:inherit;outline:none}
input:focus{border-color:var(--pink);box-shadow:0 0 0 3px #d85b9b20}
button{width:100%;border:0;border-radius:12px;background:var(--pink);color:white;font-weight:700;font-size:15px;padding:14px;margin-top:20px;cursor:pointer}
button:disabled{opacity:.6;cursor:wait}
#status{min-height:24px;margin-top:16px;font-size:14px;color:var(--muted)}
#code{display:none;margin-top:14px;border:1px dashed #d85b9b;border-radius:14px;background:#fff6fa;padding:17px;text-align:center}
#code strong{display:block;font-size:27px;letter-spacing:5px;color:#a52c70;margin:5px 0}
small{display:block;color:var(--muted);line-height:1.5;margin-top:18px}
</style>
</head>
<body>
<main>
<div class="logo">🩷</div>
<h1>Conectar à Nina Bot</h1>
<p>Informe o token de acesso e o número do WhatsApp com código do país e DDD. A Nina vai gerar seu código de pareamento.</p>
<form id="pair-form">
<label for="token">Token de acesso</label>
<input id="token" type="password" autocomplete="off" required minlength="24" placeholder="Seu token de pareamento">
<label for="phone">Número do WhatsApp</label>
<input id="phone" type="tel" inputmode="numeric" autocomplete="tel" required placeholder="5511999999999">
<button id="submit" type="submit">Gerar código de pareamento</button>
</form>
<div id="status" role="status" aria-live="polite"></div>
<div id="code"><span>Digite este código no WhatsApp</span><strong id="code-value"></strong></div>
<small>O token não é salvo no navegador. Use esta página somente no endereço oficial da sua Nina Bot.</small>
</main>
<script>
const form=document.querySelector("#pair-form"),button=document.querySelector("#submit"),status=document.querySelector("#status"),codeBox=document.querySelector("#code"),codeValue=document.querySelector("#code-value");
form.addEventListener("submit",async event=>{
 event.preventDefault();button.disabled=true;codeBox.style.display="none";status.textContent="Solicitando código...";
 const token=document.querySelector("#token").value.trim(),phone=document.querySelector("#phone").value.replace(/\D/g,"");
 try{
  const response=await fetch("/api/pairing/request",{method:"POST",headers:{"content-type":"application/json","authorization":"Bearer "+token},body:JSON.stringify({phoneNumber:phone})});
  const data=await response.json();
  if(!response.ok)throw new Error(data.error||"pairing_failed");
  codeValue.textContent=data.code;codeBox.style.display="block";status.textContent="Código gerado. Use-o no WhatsApp para concluir o pareamento.";
 }catch(error){
  const messages={unauthorized:"Token de acesso inválido.",invalid_phone_number:"Confira o número e inclua país e DDD.",whatsapp_offline:"A Nina ainda está conectando ao WhatsApp. Tente novamente em instantes.",already_registered:"Esta sessão já está pareada.",pairing_failed:"Não foi possível gerar o código agora."};
  status.textContent=messages[error.message]||"Falha ao solicitar o código.";
 }finally{button.disabled=false;}
});
</script>
</body>
</html>`;

export function createHttpServer() {
  return http.createServer(async (request, response) => {
    const pathname = new URL(request.url || "/", "http://localhost").pathname;

    if (request.method === "GET" && pathname === "/") {
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
      });
      response.end(pairingPage);
      return;
    }

    if (request.method === "GET" && pathname === "/health") {
      sendJson(response, 200, {
        ok: true,
        service: "nina-bot",
        database: "connected",
        ...getBotStatus(),
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000)
      });
      return;
    }

    if (request.method === "POST" && pathname === "/api/pairing/request") {
      if (!tokenMatches(request)) {
        sendJson(response, 401, { ok: false, error: "unauthorized" });
        return;
      }

      let payload;
      try {
        payload = await readJsonBody(request);
      } catch (error) {
        sendJson(response, error.statusCode || 400, {
          ok: false,
          error: error.message === "payload_too_large" ? "payload_too_large" : "invalid_json"
        });
        return;
      }

      const phoneNumber = payload && typeof payload === "object" && !Array.isArray(payload) &&
        typeof payload.phoneNumber === "string" ? payload.phoneNumber.replace(/\D/g, "") : "";

      if (!/^\d{8,15}$/.test(phoneNumber)) {
        sendJson(response, 400, { ok: false, error: "invalid_phone_number" });
        return;
      }

      try {
        const code = await requestPairingCode(phoneNumber);
        sendJson(response, 200, { ok: true, code });
      } catch (error) {
        const unavailable = error.message === "whatsapp_offline";
        const registered = error.message === "already_registered";
        sendJson(response, unavailable ? 503 : registered ? 409 : 502, {
          ok: false,
          error: unavailable ? "whatsapp_offline" : registered ? "already_registered" : "pairing_failed"
        });
      }
      return;
    }

    sendJson(response, 404, { ok: false, error: "not_found" });
  });
}
