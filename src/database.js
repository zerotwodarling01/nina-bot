import { createClient } from '@libsql/client';

let client;

export async function connectDatabase() {
  const url = process.env.TURSO_DATABASE_URL;
  const authToken = process.env.TURSO_AUTH_TOKEN;

  if (!url || !authToken) {
    throw new Error('TURSO_DATABASE_URL e TURSO_AUTH_TOKEN precisam estar configurados.');
  }

  client = createClient({ url, authToken });

  await client.execute(`
    CREATE TABLE IF NOT EXISTS bot_auth (
      id TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await client.execute('SELECT 1');
  return client;
}

export function getDatabase() {
  if (!client) throw new Error('Banco de dados ainda não foi conectado.');
  return client;
}
