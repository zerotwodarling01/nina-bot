import { initializeDatabase, closeDatabase } from "./database.js";
import { createAuthState } from "./auth-state.js";
import { startNinaBot } from "./bot.js";
import { createHttpServer } from "./server.js";

const PORT = Number(process.env.PORT || 8000);

await initializeDatabase();
const authState = await createAuthState();

if (process.env.NINA_BOT_DISABLE_WHATSAPP !== "1") {
  startNinaBot(authState).catch((error) => {
    console.error("[Nina] Não foi possível iniciar o Baileys:", error.message);
  });
}

const server = createHttpServer();
server.listen(PORT, "0.0.0.0", () => {
  console.log(`[Nina] Servidor ativo na porta ${PORT}.`);
  console.log("[Nina] Painel de pareamento disponível na rota /.");
});

async function shutdown(signal) {
  console.log(`[Nina] Recebido ${signal}; encerrando...`);
  server.close(async () => {
    await closeDatabase().catch((error) =>
      console.error("[Nina] Erro ao fechar PostgreSQL:", error.message)
    );
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
