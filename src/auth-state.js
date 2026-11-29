import { createSerialWriteQueue } from './write-queue.js';

const STATE_ID = 'auth_state';
const LEGACY_CREDS_ID = 'creds';

const STATE_UPSERT_SQL = `INSERT INTO bot_auth (id, value, updated_at)
  VALUES (?, ?, CURRENT_TIMESTAMP)
  ON CONFLICT(id) DO UPDATE SET
    value = excluded.value,
    updated_at = CURRENT_TIMESTAMP`;

const LEGACY_KEY_PREFIX = 'key:';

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

  return createSingleTursoAuthState({
    db: database.getDatabase(),
    BufferJSON: baileys.BufferJSON,
    initAuthCreds: baileys.initAuthCreds,
    proto: baileys.proto,
    logger
  });
}

/**
 * Keeps the complete Baileys authentication state in one Turso row.
 *
 * The old implementation stored creds and every Signal key as separate
 * database rows. This implementation loads the whole state once and serves
 * key reads from memory, while serializing complete-state snapshots back to
 * Turso. That removes the per-key network round trips during normal operation.
 *
 * The legacy row format is read once for migration when auth_state does not
 * exist. Legacy rows are intentionally retained until the new state has been
 * persisted successfully, so a failed migration does not destroy the old
 * session.
 */
export async function createTursoAuthState(options) {
  return createSingleTursoAuthState(options);
}

export async function createSingleTursoAuthState({
  db,
  BufferJSON,
  initAuthCreds,
  proto,
  logger
}) {
  const writeQueue = createSerialWriteQueue();
  const serialize = value => JSON.stringify(value, BufferJSON.replacer);
  const deserialize = value => JSON.parse(value, BufferJSON.reviver);

  const loadStartedAt = Date.now();
  const result = await db.execute('SELECT id, value FROM bot_auth');

  let state;
  let migratedFromLegacy = false;

  const storedState = result.rows.find(row => row.id === STATE_ID);

  if (storedState) {
    state = deserialize(storedState.value);
  } else {
    const legacyCreds = result.rows.find(row => row.id === LEGACY_CREDS_ID);
    const creds = legacyCreds
      ? deserialize(legacyCreds.value)
      : initAuthCreds();

    const keys = {};

    for (const row of result.rows) {
      if (!row.id.startsWith(LEGACY_KEY_PREFIX)) continue;

      const [, type, id] = row.id.split(':');
      if (!type || !id) continue;

      if (!keys[type]) keys[type] = {};
      keys[type][id] = deserialize(row.value);
    }

    state = { creds, keys };
    migratedFromLegacy = Boolean(legacyCreds || Object.keys(keys).length);
  }

  if (!state || !state.creds || !state.keys) {
    throw new Error('Stored Baileys auth state is invalid.');
  }

  logger?.info({
    operation: 'auth.load',
    storedSingleState: Boolean(storedState),
    migratedFromLegacy,
    durationMs: Date.now() - loadStartedAt
  }, 'Estado de autenticação carregado do Turso.');

  const persistSnapshot = serialized => writeQueue.enqueue(async () => {
    const startedAt = Date.now();

    try {
      await db.execute({
        sql: STATE_UPSERT_SQL,
        args: [STATE_ID, serialized]
      });

      logger?.debug({
        operation: 'auth.state.save',
        serializedBytes: Buffer.byteLength(serialized),
        durationMs: Date.now() - startedAt
      }, 'Estado completo do Baileys persistido.');
    } catch (error) {
      logger?.error({
        err: error,
        serializedBytes: Buffer.byteLength(serialized),
        durationMs: Date.now() - startedAt
      }, 'Falha ao persistir o estado completo do Baileys.');

      throw error;
    }
  });

  const keys = {
    async get(type, ids) {
      if (!ids.length) return {};

      const data = {};

      for (const id of ids) {
        let value = state.keys[type]?.[id];

        if (type === 'app-state-sync-key' && value) {
          value = proto.Message.AppStateSyncKeyData.fromObject(value);
        }

        data[id] = value;
      }

      logger?.debug({
        operation: 'auth.keys.get',
        keyType: type,
        requestedCount: ids.length,
        foundCount: ids.filter(id => state.keys[type]?.[id] != null).length,
        source: 'memory'
      }, 'Leitura de chaves do Baileys concluída.');

      return data;
    },

    async set(data) {
      for (const [type, entries] of Object.entries(data)) {
        if (!state.keys[type]) state.keys[type] = {};

        for (const [id, value] of Object.entries(entries ?? {})) {
          if (value == null) {
            delete state.keys[type][id];
          } else {
            state.keys[type][id] = value;
          }
        }
      }

      const serialized = serialize(state);
      return persistSnapshot(serialized);
    },

    async clear() {
      return writeQueue.enqueue(async () => {
        await db.execute({
          sql: `DELETE FROM bot_auth
            WHERE id = ? OR id = ? OR id LIKE 'key:%'`,
          args: [STATE_ID, LEGACY_CREDS_ID]
        });

        logger?.info({
          operation: 'auth.clear'
        }, 'Estado de autenticação do Baileys removido.');
      });
    }
  };

  return {
    state: { creds: state.creds, keys },

    async saveCreds() {
      return persistSnapshot(serialize(state));
    },

    flushPendingWrites() {
      return writeQueue.drain();
    },

    get pendingWrites() {
      return writeQueue.pending;
    }
  };
}
