import pg from "pg";

const { Pool } = pg;

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error("DATABASE_URL não foi configurada.");
}

const pool = new Pool({
  connectionString,
  max: 2,
  min: 0,
  idleTimeoutMillis: 10_000,
  connectionTimeoutMillis: 10_000,
  allowExitOnIdle: false,
  application_name: "nina-bot"
});

pool.on("error", (error) => {
  console.error("[Nina] Erro inesperado no pool PostgreSQL:", error.message);
});

export async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS nina_auth_state (
      scope TEXT NOT NULL,
      key_type TEXT NOT NULL DEFAULT '',
      key_id TEXT NOT NULL DEFAULT '',
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (scope, key_type, key_id)
    )
  `);
  await pool.query("SELECT 1");
  console.log("[Nina] PostgreSQL conectado e estrutura verificada.");
}

export async function loadAuthState() {
  const { rows } = await pool.query(
    "SELECT scope, key_type, key_id, value FROM nina_auth_state"
  );

  const state = { creds: null, keys: {} };
  for (const row of rows) {
    if (row.scope === "creds") {
      state.creds = row.value;
    } else if (row.scope === "key") {
      if (!state.keys[row.key_type]) state.keys[row.key_type] = {};
      state.keys[row.key_type][row.key_id] = row.value;
    }
  }
  return state;
}

export async function getAuthKeys(type, ids) {
  if (!ids.length) return {};
  const { rows } = await pool.query(
    "SELECT key_id, value FROM nina_auth_state WHERE scope = 'key' AND key_type = $1 AND key_id = ANY($2::text[])",
    [type, ids]
  );
  return Object.fromEntries(rows.map((row) => [row.key_id, row.value]));
}

export async function saveAuthChanges(changes) {
  if (!Array.isArray(changes) || changes.length === 0) return;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const change of changes) {
      if (change.scope === "creds" && change.op === "set") {
        await client.query(
          `INSERT INTO nina_auth_state (scope, key_type, key_id, value)
           VALUES ('creds', '', '', $1::jsonb)
           ON CONFLICT (scope, key_type, key_id)
           DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
          [JSON.stringify(change.value)]
        );
        continue;
      }

      if (change.scope !== "keys" || typeof change.type !== "string" || typeof change.id !== "string") {
        throw new Error("Alteração de autenticação inválida.");
      }

      if (change.op === "delete") {
        await client.query(
          "DELETE FROM nina_auth_state WHERE scope = 'key' AND key_type = $1 AND key_id = $2",
          [change.type, change.id]
        );
      } else if (change.op === "set") {
        await client.query(
          `INSERT INTO nina_auth_state (scope, key_type, key_id, value)
           VALUES ('key', $1, $2, $3::jsonb)
           ON CONFLICT (scope, key_type, key_id)
           DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
          [change.type, change.id, JSON.stringify(change.value)]
        );
      } else {
        throw new Error("Operação de autenticação desconhecida.");
      }
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function closeDatabase() {
  await pool.end();
}
