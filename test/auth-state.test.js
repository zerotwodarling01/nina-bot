import test from 'node:test';
import assert from 'node:assert/strict';

const BufferJSON = {
  replacer(_key, value) {
    if (value?.type === 'Buffer' && Array.isArray(value.data)) {
      return { __testBuffer: true, data: value.data };
    }
    return value;
  },
  reviver(_key, value) {
    if (value?.__testBuffer === true && Array.isArray(value.data)) {
      return Buffer.from(value.data);
    }
    return value;
  }
};

class FakeDatabase {
  constructor(rows = new Map()) {
    this.rows = rows;
    this.transactionCount = 0;
    this.commitCount = 0;
    this.rollbackCount = 0;
    this.batchCalls = [];
    this.events = [];
    this.activeTransactions = 0;
    this.maxActiveTransactions = 0;
    this.batchGate = null;
    this.batchStarted = null;
    this.nextBatchError = null;
  }

  async execute({ sql, args = [] }) {
    if (sql.startsWith('SELECT value FROM bot_auth')) {
      const value = this.rows.get(args[0]);
      return { rows: value === undefined ? [] : [{ value }] };
    }

    if (sql.startsWith('SELECT id, value FROM bot_auth')) {
      const rows = [];
      for (const id of args) {
        const value = this.rows.get(id);
        if (value !== undefined) rows.push({ id, value });
      }
      return { rows };
    }

    if (sql.includes("VALUES ('creds',")) {
      this.events.push('creds:write');
      this.rows.set('creds', args[0]);
      return { rowsAffected: 1 };
    }

    throw new Error(`Unexpected SQL in fake database: ${sql}`);
  }

  async transaction(mode) {
    assert.equal(mode, 'write');
    this.transactionCount += 1;
    this.activeTransactions += 1;
    this.maxActiveTransactions = Math.max(
      this.maxActiveTransactions,
      this.activeTransactions
    );

    let closed = false;
    const db = this;

    return {
      get closed() {
        return closed;
      },

      async batch(statements) {
        db.batchCalls.push(statements);
        db.events.push('keys:batch:start');
        db.batchStarted?.();

        if (db.batchGate) {
          const gate = db.batchGate;
          db.batchGate = null;
          await gate;
        }

        if (db.nextBatchError) {
          const error = db.nextBatchError;
          db.nextBatchError = null;
          db.events.push('keys:batch:failed');
          throw error;
        }

        for (const statement of statements) {
          if (statement.sql.startsWith('DELETE')) {
            db.rows.delete(statement.args[0]);
          } else {
            db.rows.set(statement.args[0], statement.args[1]);
          }
        }

        db.events.push('keys:batch:end');
      },

      async commit() {
        db.commitCount += 1;
        db.activeTransactions -= 1;
        closed = true;
      },

      async rollback() {
        db.rollbackCount += 1;
        db.activeTransactions -= 1;
        closed = true;
      },

      close() {
        if (!closed) {
          db.activeTransactions -= 1;
          closed = true;
        }
      }
    };
  }
}

async function createStore(db, overrides = {}) {
  const module = await import('../src/auth-state.js').catch(() => ({}));
  assert.equal(
    typeof module.createTursoAuthState,
    'function',
    'src/auth-state.js must export createTursoAuthState() for injected-store tests'
  );

  return module.createTursoAuthState({
    db,
    BufferJSON,
    initAuthCreds: () => ({ registered: false, testCredential: 'new' }),
    proto: {
      Message: {
        AppStateSyncKeyData: {
          fromObject: value => ({ ...value, reconstructed: true })
        }
      }
    },
    logger: null,
    ...overrides
  });
}

test('loads persisted credentials and revives key values on lazy reads', async () => {
  const rows = new Map([
    ['creds', JSON.stringify({ registered: true, me: 'saved' })],
    ['key:session:peer-one', JSON.stringify({ key: Buffer.from([4, 5, 6]) }, BufferJSON.replacer)],
    ['key:app-state-sync-key:app-one', JSON.stringify({ keyData: 'sync' })]
  ]);
  const db = new FakeDatabase(rows);
  const store = await createStore(db);

  assert.equal(store.state.creds.registered, true);
  assert.equal(store.state.creds.me, 'saved');

  const sessions = await store.state.keys.get('session', ['peer-one']);
  assert.deepEqual(sessions['peer-one'].key, Buffer.from([4, 5, 6]));

  const appState = await store.state.keys.get('app-state-sync-key', ['app-one']);
  assert.equal(appState['app-one'].reconstructed, true);
  assert.equal(appState['app-one'].keyData, 'sync');
});

test('persists all key mutations in one transaction batch, including deletes', async () => {
  const db = new FakeDatabase(new Map([['key:lid-mapping:old', '"previous"']]));
  const store = await createStore(db);

  await store.state.keys.set({
    session: {
      'peer-one': { key: Buffer.from([1, 2, 3]) }
    },
    'lid-mapping': {
      old: null
    }
  });

  assert.equal(db.transactionCount, 1);
  assert.equal(db.batchCalls.length, 1);
  assert.equal(db.batchCalls[0].length, 2);
  assert.equal(db.commitCount, 1);
  assert.equal(db.rollbackCount, 0);
  assert.equal(db.rows.has('key:lid-mapping:old'), false);

  const persisted = JSON.parse(
    db.rows.get('key:session:peer-one'),
    BufferJSON.reviver
  );
  assert.deepEqual(persisted.key, Buffer.from([1, 2, 3]));
});

test('serializes key transactions and credential snapshots through one queue', async () => {
  const db = new FakeDatabase();
  let releaseBatch;
  let markBatchStarted;
  const gate = new Promise(resolve => { releaseBatch = resolve; });
  const batchStarted = new Promise(resolve => { markBatchStarted = resolve; });
  db.batchGate = gate;
  db.batchStarted = markBatchStarted;

  const store = await createStore(db);
  const keyWrite = store.state.keys.set({
    session: { 'peer-one': { counter: 1 } }
  });

  await batchStarted;
  const credsWrite = store.saveCreds();

  await Promise.resolve();
  assert.deepEqual(db.events, ['keys:batch:start']);

  releaseBatch();
  await Promise.all([keyWrite, credsWrite]);

  assert.deepEqual(db.events, [
    'keys:batch:start',
    'keys:batch:end',
    'creds:write'
  ]);
  assert.equal(db.maxActiveTransactions, 1);
});

test('rolls back failed key batches and keeps the queue usable', async () => {
  const db = new FakeDatabase();
  db.nextBatchError = new Error('simulated Turso batch failure');
  const store = await createStore(db);

  await assert.rejects(
    store.state.keys.set({
      session: { 'peer-one': { counter: 1 } }
    }),
    /simulated Turso batch failure/
  );

  assert.equal(db.rollbackCount, 1);
  assert.equal(db.commitCount, 0);
  assert.equal(db.activeTransactions, 0);

  await store.saveCreds();
  await store.flushPendingWrites();

  assert.deepEqual(db.events, [
    'keys:batch:start',
    'keys:batch:failed',
    'creds:write'
  ]);
  assert.equal(store.pendingWrites, 0);
});

test('shared auth-state loader reuses one state instance across reconnects', async () => {
  const { createSharedAuthStateLoader } = await import('../src/auth-state.js');
  let loads = 0;
  const sharedStore = { state: { creds: { registered: true } } };
  const load = createSharedAuthStateLoader(async () => {
    loads += 1;
    return sharedStore;
  });

  const [first, second] = await Promise.all([load(), load()]);
  const third = await load();

  assert.equal(first, sharedStore);
  assert.equal(second, sharedStore);
  assert.equal(third, sharedStore);
  assert.equal(loads, 1);
});

test('shared auth-state loader retries after a failed initial load', async () => {
  const { createSharedAuthStateLoader } = await import('../src/auth-state.js');
  let loads = 0;
  const sharedStore = { state: {} };
  const load = createSharedAuthStateLoader(async () => {
    loads += 1;
    if (loads === 1) throw new Error('temporary database failure');
    return sharedStore;
  });

  await assert.rejects(load(), /temporary database failure/);
  assert.equal(await load(), sharedStore);
  assert.equal(loads, 2);
});


test('empty key updates do not open a Turso transaction', async () => {
  const db = new FakeDatabase();
  const store = await createStore(db);

  await store.state.keys.set({
    session: {},
    'lid-mapping': undefined
  });

  assert.equal(db.transactionCount, 0);
  assert.equal(store.pendingWrites, 0);
});
