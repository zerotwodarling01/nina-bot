import { createSerialWriteQueue } from './write-queue.js';

const STATE_ID = 'auth_state';
const LEGACY_CREDS_ID = 'creds';
const LEGACY_KEY_PREFIX = 'key:';
const BATCH_DELAY_MS = 25;

const STATE_SET_SQL = 'UPDATE bot_auth\n' +
  'SET value = json_set(value, ?, json(?)),\n' +
  '    updated_at = CURRENT_TIMESTAMP\n' +
  'WHERE id = ?';

const STATE_REMOVE_SQL = 'UPDATE bot_auth\n' +
  'SET value = json_remove(value, ?),\n' +
  '    updated_at = CURRENT_TIMESTAMP\n' +
  'WHERE id = ?';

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
 * Keeps the complete Baileys authentication state in RAM after one database
 * load. Normal key reads never query Turso.
 *
 * Writes contain only changed fields. Changes arriving close together are
 * coalesced and sent through one Turso batch, avoiding full auth snapshots and
 * avoiding a database round trip for every key mutation.
 *
 * Legacy rows are loaded once for migration when auth_state does not exist.
 * They are retained until the new state has been persisted successfully.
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

  let pendingChanges = new Map();
  let pendingCreds = null;
  let flushTimer = null;
  let pendingResolvers = [];

  const escapePathLabel = value => String(value)
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"');

  const keyPath = (type, id) =>
    '$.keys."' + escapePathLabel(type) + '"."' + escapePathLabel(id) + '"';

  const scheduleFlush = () => {
    if (flushTimer) return;

    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flushPendingChanges();
    }, BATCH_DELAY_MS);

    flushTimer.unref?.();
  };

  const enqueueChanges = ({ changes = [], creds = undefined } = {}) => {
    if (changes.length === 0 && creds === undefined) {
      return Promise.resolve();
    }

    for (const change of changes) {
      pendingChanges.set(change.key, change);
    }

    if (creds !== undefined) {
      pendingCreds = serialize(creds);
    }

    const promise = new Promise((resolve, reject) => {
      pendingResolvers.push({ resolve, reject });
    });

    scheduleFlush();
    return promise;
  };

  const flushPendingChanges = async () => {
    if (pendingChanges.size === 0 && pendingCreds === null) return;

    const changes = pendingChanges;
    const creds = pendingCreds;
    const resolvers = pendingResolvers;

    pendingChanges = new Map();
    pendingCreds = null;
    pendingResolvers = [];

    const statements = [];

    if (creds !== null) {
      statements.push({
        sql: STATE_SET_SQL,
        args: ['$.creds', creds, STATE_ID]
      });
    }

    for (const change of changes.values()) {
      if (change.value === null) {
        statements.push({
          sql: STATE_REMOVE_SQL,
          args: [keyPath(change.type, change.id), STATE_ID]
        });
      } else {
        statements.push({
          sql: STATE_SET_SQL,
          args: [
            keyPath(change.type, change.id),
            change.value,
            STATE_ID
          ]
        });
      }
    }

    const startedAt = Date.now();

    try {
      await writeQueue.enqueue(async () => {
        if (statements.length === 1) {
          await db.execute(statements[0]);
        } else {
          await db.batch(statements, 'write');
        }
      });

      logger?.debug({
        operation: 'auth.state.patch',
        changedFields: statements.length,
        serializedBytes: statements.reduce(
          (total, statement) => total + (
            statement.args[1] === undefined
              ? 0
              : Buffer.byteLength(String(statement.args[1]))
          ),
          0
        ),
        durationMs: Date.now() - startedAt
      }, 'Alterações do estado do Baileys persistidas em lote.');

      for (const resolver of resolvers) resolver.resolve();
    } catch (error) {
      logger?.error({
        err: error,
        changedFields: statements.length,
        durationMs: Date.now() - startedAt
      }, 'Falha ao persistir alterações do estado do Baileys.');

      for (const resolver of resolvers) resolver.reject(error);
    }

    if (pendingChanges.size > 0 || pendingCreds !== null) {
      scheduleFlush();
    }
  };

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
      const changes = [];

      for (const [type, entries] of Object.entries(data)) {
        if (!state.keys[type]) state.keys[type] = {};

        for (const [id, value] of Object.entries(entries ?? {})) {
          if (value == null) {
            delete state.keys[type][id];
          } else {
            state.keys[type][id] = value;
          }

          changes.push({
            key: type + '\u0000' + id,
            type,
            id,
            value: value == null ? null : serialize(value)
          });
        }
      }

      return enqueueChanges({ changes });
    },

    async clear() {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }

      const pending = pendingResolvers;
      pendingChanges = new Map();
      pendingCreds = null;
      pendingResolvers = [];

      return writeQueue.enqueue(async () => {
        await db.execute({
          sql: 'DELETE FROM bot_auth\n' +
            'WHERE id = ? OR id = ? OR id LIKE \'key:%\'',
          args: [STATE_ID, LEGACY_CREDS_ID]
        });

        logger?.info({
          operation: 'auth.clear'
        }, 'Estado de autenticação do Baileys removido.');
      }).then(
        () => pending.forEach(({ resolve }) => resolve()),
        error => pending.forEach(({ reject }) => reject(error))
      );
    }
  };

  return {
    state: { creds: state.creds, keys },

    async saveCreds() {
      return enqueueChanges({ creds: state.creds });
    },

    flushPendingWrites() {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }

      return flushPendingChanges().then(() => writeQueue.drain());
    },

    get pendingWrites() {
      return writeQueue.pending + pendingResolvers.length;
    }
  };
}
