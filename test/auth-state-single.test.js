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

      if (typeof query === 'object' && query.sql.includes('INSERT INTO bot_auth')) {
        const [id, value] = query.args;
        const existing = rows.find(row => row.id === id);
        if (existing) {
          existing.value = value;
        } else {
          rows.push({ id, value });
        }
        return { rows: [] };
      }

      if (typeof query === 'object' && query.sql.includes('DELETE FROM bot_auth')) {
        rows.splice(0, rows.length);
        return { rows: [] };
      }

      throw new Error(`Unexpected query: ${JSON.stringify(query)}`);
    }
  };
}

test('loads legacy rows once and serves subsequent key reads from memory', async () => {
  const db = makeDb([
    { id: 'creds', value: JSON.stringify({ registered: true }) },
    { id: 'key:pre-key:abc', value: JSON.stringify({ key: 'value' }) }
  ]);

  const auth = await createSingleTursoAuthState({
    db,
    BufferJSON,
    initAuthCreds: () => ({ registered: false }),
    proto: { Message: { AppStateSyncKeyData: { fromObject: value => value } } }
  });

  assert.equal(auth.state.creds.registered, true);
  assert.deepEqual(await auth.state.keys.get('pre-key', ['abc']), {
    abc: { key: 'value' }
  });
  assert.equal(db.calls.filter(query => typeof query === 'string').length, 1);
});

test('persists the complete auth state as one row after a key update', async () => {
  const db = makeDb([
    { id: 'auth_state', value: JSON.stringify({
      creds: { registered: true },
      keys: { 'pre-key': { abc: { key: 'old' } } }
    }) }
  ]);

  const auth = await createSingleTursoAuthState({
    db,
    BufferJSON,
    initAuthCreds: () => ({ registered: false }),
    proto: { Message: { AppStateSyncKeyData: { fromObject: value => value } } }
  });

  await auth.state.keys.set({
    'pre-key': { abc: { key: 'new' } }
  });

  assert.deepEqual(await auth.state.keys.get('pre-key', ['abc']), {
    abc: { key: 'new' }
  });

  const stateRow = db.calls
    .filter(query => typeof query === 'object' && query.sql.includes('INSERT INTO bot_auth'))
    .at(-1);

  assert.ok(stateRow);
  assert.equal(stateRow.args[0], 'auth_state');

  const persisted = JSON.parse(stateRow.args[1]);
  assert.deepEqual(persisted.keys['pre-key'].abc, { key: 'new' });
});

test('saveCreds persists creds and keys together', async () => {
  const db = makeDb([
    { id: 'auth_state', value: JSON.stringify({
      creds: { registered: false },
      keys: {}
    }) }
  ]);

  const auth = await createSingleTursoAuthState({
    db,
    BufferJSON,
    initAuthCreds: () => ({ registered: false }),
    proto: { Message: { AppStateSyncKeyData: { fromObject: value => value } } }
  });

  auth.state.creds.registered = true;
  await auth.saveCreds();

  const stateRow = db.calls
    .filter(query => typeof query === 'object' && query.sql.includes('INSERT INTO bot_auth'))
    .at(-1);

  assert.equal(JSON.parse(stateRow.args[1]).creds.registered, true);
});

test('clear removes the single state and legacy rows', async () => {
  const db = makeDb([
    { id: 'auth_state', value: JSON.stringify({ creds: {}, keys: {} }) },
    { id: 'creds', value: JSON.stringify({}) },
    { id: 'key:pre-key:abc', value: JSON.stringify({}) }
  ]);

  const auth = await createSingleTursoAuthState({
    db,
    BufferJSON,
    initAuthCreds: () => ({}),
    proto: { Message: { AppStateSyncKeyData: { fromObject: value => value } } }
  });

  await auth.state.keys.clear();
  assert.equal(db.calls.at(-1).sql.includes('DELETE FROM bot_auth'), true);
  assert.equal(db.calls.at(-1).args[0], 'auth_state');
});
