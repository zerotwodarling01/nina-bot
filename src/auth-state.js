import { createSerialWriteQueue } from './write-queue.js';

const CREDS_UPSERT_SQL = `INSERT INTO bot_auth (id, value, updated_at)
  VALUES ('creds', ?, CURRENT_TIMESTAMP)
  ON CONFLICT(id) DO UPDATE SET
    value = excluded.value,
    updated_at = CURRENT_TIMESTAMP`;

const KEY_UPSERT_SQL = `INSERT INTO bot_auth (id, value, updated_at)
  VALUES (?, ?, CURRENT_TIMESTAMP)
  ON CONFLICT(id) DO UPDATE SET
    value = excluded.value,
    updated_at = CURRENT_TIMESTAMP`;

export function createSharedAuthStateLoader(load) {
  if (typeof load !== 'function') {
    throw new TypeError('The auth-state loader must be a function.');
  }

  let statePromise;

  return function loadSharedAuthState() {
    if (!statePromise) {
      const pendingLoad = Promise.resolve().then(load);
      statePromise = pendingLoad;

      pendingLoad.catch(() => {
        if (statePromise === pendingLoad) {
          statePromise = undefined;
        }
      });
    }

    return statePromise;
  };
}

export async function useTursoAuthState(logger) {
  const [baileys, database] = await Promise.all([
    import('@whiskeysockets/baileys'),
    import('./database.js')
  ]);

  return createTursoAuthState({
    db: database.getDatabase(),
    BufferJSON: baileys.BufferJSON,
    initAuthCreds: baileys.initAuthCreds,
    proto: baileys.proto,
    logger
  });
}

export async function createTursoAuthState({ db, BufferJSON, initAuthCreds, proto, logger }) {
  const writeQueue = createSerialWriteQueue();
  const serialize = value => JSON.stringify(value, BufferJSON.replacer);
  const deserialize = value => JSON.parse(value, BufferJSON.reviver);

  const loadStartedAt = Date.now();
  const result = await db.execute({
    sql: 'SELECT value FROM bot_auth WHERE id = ?',
    args: ['creds']
  });

  const hasStoredCreds = result.rows.length > 0;
  const creds = hasStoredCreds
    ? deserialize(result.rows[0].value)
    : initAuthCreds();

  logger?.info({
    operation: 'auth.load',
    storedCredentials: hasStoredCreds,
    durationMs: Date.now() - loadStartedAt
  }, 'Estado de autenticação carregado do Turso.');

  const keys = {
    async get(type, ids) {
      if (!ids.length) return {};

      const startedAt = Date.now();
      try {
        const placeholders = ids.map(() => '?').join(',');
        const result = await db.execute({
          sql: `SELECT id, value FROM bot_auth WHERE id IN (${placeholders})`,
          args: ids.map(id => `key:${type}:${id}`)
        });

        const data = {};
        for (const row of result.rows) {
          const id = row.id.slice(`key:${type}:`.length);
          let value = deserialize(row.value);

          if (type === 'app-state-sync-key' && value) {
            value = proto.Message.AppStateSyncKeyData.fromObject(value);
          }

          data[id] = value;
        }

        logger?.debug({
          operation: 'auth.keys.get',
          keyType: type,
          requestedCount: ids.length,
          foundCount: result.rows.length,
          durationMs: Date.now() - startedAt
        }, 'Leitura de chaves do Baileys concluída.');

        return data;
      } catch (error) {
        logger?.error({ err: error, keyType: type, requestedCount: ids.length }, 'Falha ao carregar chaves do Baileys.');
        throw error;
      }
    },

    async set(data) {
      const statements = [];
      const keyTypes = [];

      for (const [type, entries] of Object.entries(data)) {
        const values = Object.entries(entries ?? {});
        if (values.length === 0) continue;

        keyTypes.push(type);
        for (const [id, value] of values) {
          const key = `key:${type}:${id}`;

          if (value == null) {
            statements.push({
              sql: 'DELETE FROM bot_auth WHERE id = ?',
              args: [key]
            });
          } else {
            statements.push({
              sql: KEY_UPSERT_SQL,
              args: [key, serialize(value)]
            });
          }
        }
      }

      if (statements.length === 0) return;

      const queuedAt = Date.now();
      return writeQueue.enqueue(async () => {
        const startedAt = Date.now();
        let tx;

        try {
          tx = await db.transaction('write');
          await tx.batch(statements);
          await tx.commit();

          logger?.debug({
            operation: 'auth.keys.set',
            keyTypes,
            mutationCount: statements.length,
            queueWaitMs: startedAt - queuedAt,
            durationMs: Date.now() - startedAt
          }, 'Alterações das chaves do Baileys persistidas.');
        } catch (error) {
          let rollbackError;
          if (tx && !tx.closed) {
            try {
              await tx.rollback();
            } catch (caughtRollbackError) {
              rollbackError = caughtRollbackError;
            }
          }

          logger?.error({
            err: error,
            rollbackErr: rollbackError,
            keyTypes,
            mutationCount: statements.length,
            queueWaitMs: startedAt - queuedAt,
            durationMs: Date.now() - startedAt
          }, 'Falha ao persistir alterações das chaves do Baileys.');

          throw error;
        } finally {
          tx?.close();
        }
      });
    },

    async clear() {
      const queuedAt = Date.now();
      return writeQueue.enqueue(async () => {
        const startedAt = Date.now();
        try {
          await db.execute("DELETE FROM bot_auth WHERE id LIKE 'key:%'");
          logger?.info({
            operation: 'auth.keys.clear',
            queueWaitMs: startedAt - queuedAt,
            durationMs: Date.now() - startedAt
          }, 'Chaves do Baileys removidas do armazenamento.');
        } catch (error) {
          logger?.error({ err: error }, 'Falha ao limpar chaves do Baileys.');
          throw error;
        }
      });
    }
  };

  return {
    state: { creds, keys },

    async saveCreds() {
      // Snapshot before enqueueing so each event persists the credentials
      // as they existed when this save was requested.
      const serialized = serialize(creds);
      const queuedAt = Date.now();

      return writeQueue.enqueue(async () => {
        const startedAt = Date.now();
        try {
          await db.execute({
            sql: CREDS_UPSERT_SQL,
            args: [serialized]
          });

          logger?.debug({
            operation: 'auth.creds.save',
            serializedBytes: Buffer.byteLength(serialized),
            queueWaitMs: startedAt - queuedAt,
            durationMs: Date.now() - startedAt
          }, 'Credenciais do Baileys persistidas.');
        } catch (error) {
          logger?.error({ err: error }, 'Falha ao salvar credenciais do Baileys.');
          throw error;
        }
      });
    },

    flushPendingWrites() {
      return writeQueue.drain();
    },

    get pendingWrites() {
      return writeQueue.pending;
    }
  };
}
