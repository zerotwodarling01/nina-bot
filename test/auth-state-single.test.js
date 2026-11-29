import test from 'node:test';
import assert from 'node:assert/strict';
import { createSingleTursoAuthState } from '../src/auth-state.js';

const BufferJSON = {
  replacer: (_, value) => value,
  reviver: (_, value) => value
};

function makeDb(rows = []) {
  const calls = [];

  return {
    calls,
    async execute(query) {
      calls.push(query);

      if (typeof query === 'string' && query === 'SELECT id, value FROM bot_auth') {
        return { rows };
      }

      if (typeof query === 'object' && query.sql.includes('json_patch')) {
        const row = rows.find(item => item.id === 'auth_state');
        if (!row) throw new Error('auth_state row is missing');

        const patch = JSON.parse(query.args[0]);
        const current = JSON.parse(row.value);

        const mergePatch = (target, source) => {
          for (const [key, value] of Object.entries(source)) {
            if (value === null) {
              delete target[key];
            } else if (
              value &&
              typeof value === 'object' &&
              !Array.isArray(value) &&
              target[key] &&
              typeof target[key] === 'object' &&
              !Array.isArray(target[key])
            ) {
              mergePatch(target[key], value);
            } else {
              target[key] = value;
            }
          }
        };

        mergePatch(current, patch);
        row.value = JSON.stringify(current);
        return { rows: [] };
      }

      if (typeof query === 'object' && query.sql.includes('DELETE FROM bot_auth')) {
        rows.splice(0, rows.length);
        return { rows: [] };
      }

      throw new Error('Unexpected query: ' + JSON.stringify(query));
    },

    async batch(statements) {
      calls.push({ batch: statements });
      for (const statement of statements) {
        await this.execute(statement);
      }
      return { results: [] };
    }
  };
}

function createStore(db) {
  return createSingleTursoAuthState({
    db,
    BufferJSON,
    initAuthCreds: () => ({ registered: false }),
    proto: {
      Message: {
        AppStateSyncKeyData: {
          fromObject: value => ({ ...value, reconstructed: true })
        }
      }
    }
  });
}

test('loads the complete state once and serves key reads from RAM', async () => {
  const db = makeDb([
    {
      id: 'auth_state',
      value: JSON.stringify({
        creds: { registered: true },
        keys: { session: { peer: { key: 'value' } } }
      })
    }
  ]);

  const auth = await createStore(db);

  assert.equal(auth.state.creds.registered, true);
  assert.deepEqual(await auth.state.keys.get('session', ['peer']), {
    peer: { key: 'value' }
  });
  assert.equal(db.calls.filter(query => typeof query === 'string').length, 1);
});

test('loads legacy rows once for migration', async () => {
  const db = makeDb([
    { id: 'creds', value: JSON.stringify({ registered: true }) },
    { id: 'key:pre-key:abc', value: JSON.stringify({ key: 'value' }) }
  ]);

  const auth = await createStore(db);

  assert.equal(auth.state.creds.registered, true);
  assert.deepEqual(await auth.state.keys.get('pre-key', ['abc']), {
    abc: { key: 'value' }
  });
  assert.equal(db.calls.filter(query => typeof query === 'string').length, 1);
});

test('persists only changed key fields', async () => {
  const db = makeDb([
    {
      id: 'auth_state',
      value: JSON.stringify({
        creds: { registered: true },
        keys: {
          session: {
            old: { key: 'keep' },
            changed: { key: 'old' }
          }
        }
      })
    }
  ]);

  const auth = await createStore(db);

  await auth.state.keys.set({
    session: { changed: { key: 'new' } }
  });

  const persisted = JSON.parse(db.calls
    .find(row => row.id === 'auth_state').value);

  assert.deepEqual(persisted.keys.session.old, { key: 'keep' });
  assert.deepEqual(persisted.keys.session.changed, { key: 'new' });
  assert.equal(
    db.calls.filter(query => typeof query === 'object' && query.sql?.includes('json_patch')).length,
    1
  );
});

test('coalesces multiple changes into one Turso batch', async () => {
  const db = makeDb([
    {
      id: 'auth_state',
      value: JSON.stringify({ creds: {}, keys: {} })
    }
  ]);

  const auth = await createStore(db);

  const first = auth.state.keys.set({
    session: { one: { value: 1 } }
  });
  const second = auth.state.keys.set({
    session: { two: { value: 2 } }
  });

  await Promise.all([first, second]);

  const batches = db.calls.filter(query => query?.batch);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].batch.length, 2);

  const persisted = JSON.parse(db.calls.find(row => row.id === 'auth_state').value);
  assert.deepEqual(persisted.keys.session, {
    one: { value: 1 },
    two: { value: 2 }
  });
});

test('coalesces repeated updates to the same key before persistence', async () => {
  const db = makeDb([
    {
      id: 'auth_state',
      value: JSON.stringify({ creds: {}, keys: {} })
    }
  ]);

  const auth = await createStore(db);

  const first = auth.state.keys.set({
    session: { same: { value: 1 } }
  });
  const second = auth.state.keys.set({
    session: { same: { value: 2 } }
  });

  await Promise.all([first, second]);

  const batches = db.calls.filter(query => query?.batch);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].batch.length, 1);

  const persisted = JSON.parse(db.calls.find(row => row.id === 'auth_state').value);
  assert.deepEqual(persisted.keys.session.same, { value: 2 });
});

test('saveCreds persists only the credentials patch', async () => {
  const db = makeDb([
    {
      id: 'auth_state',
      value: JSON.stringify({
        creds: { registered: false, old: true },
        keys: { session: { peer: { key: 'keep' } } }
      })
    }
  ]);

  const auth = await createStore(db);
  auth.state.creds.registered = true;

  await auth.saveCreds();

  const persisted = JSON.parse(db.calls.find(row => row.id === 'auth_state').value);
  assert.deepEqual(persisted.creds, { registered: true, old: true });
  assert.deepEqual(persisted.keys.session.peer, { key: 'keep' });
});

test('clear removes the single state and legacy rows', async () => {
  const db = makeDb([
    { id: 'auth_state', value: JSON.stringify({ creds: {}, keys: {} }) },
    { id: 'creds', value: JSON.stringify({}) },
    { id: 'key:pre-key:abc', value: JSON.stringify({}) }
  ]);

  const auth = await createStore(db);
  await auth.state.keys.clear();

  assert.equal(db.rows.length, 0);
});

test('empty key updates do not create a database write', async () => {
  const db = makeDb([
    { id: 'auth_state', value: JSON.stringify({ creds: {}, keys: {} }) }
  ]);

  const auth = await createStore(db);
  await auth.state.keys.set({
    session: {},
    'lid-mapping': undefined
  });

  assert.equal(
    db.calls.filter(query => typeof query === 'object').length,
    0
  );
});
