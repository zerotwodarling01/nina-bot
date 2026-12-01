import test from 'node:test';
import assert from 'node:assert/strict';
import * as authState from '../src/auth-state.js';
import { createSharedAuthStateLoader } from '../src/auth-state.js';

test('phone-code pairing waits for Baileys pair-device readiness', () => {
  assert.equal(typeof authState.isPairingReadyForPhoneCode, 'function');
  assert.equal(authState.isPairingReadyForPhoneCode(undefined, false), false);
  assert.equal(authState.isPairingReadyForPhoneCode('', false), false);
  assert.equal(authState.isPairingReadyForPhoneCode('qr-payload', false), true);
  assert.equal(authState.isPairingReadyForPhoneCode('qr-payload', true), false);
});

test('loggedOut requires fresh auth even when the session was not registered', () => {
  assert.equal(typeof authState.getAuthRecoveryAction, 'function');
  assert.equal(authState.getAuthRecoveryAction(401, 401), 'reset');
  assert.equal(authState.getAuthRecoveryAction(408, 401), 'reconnect');
});

test('shares one in-flight auth-state load between concurrent callers', async () => {
  let calls = 0;
  let release;
  const loader = createSharedAuthStateLoader(() => {
    calls++;
    return new Promise(resolve => { release = resolve; });
  });

  const first = loader();
  const second = loader();

  assert.equal(calls, 0);
  await Promise.resolve();
  assert.equal(calls, 1);

  const state = { creds: { registered: false } };
  release(state);

  assert.equal(await first, state);
  assert.equal(await second, state);
  assert.equal(calls, 1);
});

test('reset causes the next caller to load a fresh auth state', async () => {
  let calls = 0;
  const loader = createSharedAuthStateLoader(async () => ({ generation: ++calls }));

  const first = await loader();
  loader.reset();
  const second = await loader();

  assert.deepEqual(first, { generation: 1 });
  assert.deepEqual(second, { generation: 2 });
  assert.equal(calls, 2);
});

test('a rejected load can be retried', async () => {
  let calls = 0;
  const loader = createSharedAuthStateLoader(async () => {
    calls++;
    if (calls === 1) throw new Error('temporary storage failure');
    return { ready: true };
  });

  await assert.rejects(loader(), /temporary storage failure/);
  assert.deepEqual(await loader(), { ready: true });
  assert.equal(calls, 2);
});

test('pairing-code expiry uses its validity window and rejects invalid timestamps', () => {
  assert.equal(typeof authState.isPairingCodeExpired, 'function');
  const generatedAt = '2026-12-01T10:00:00.000Z';
  const start = Date.parse(generatedAt);

  assert.equal(authState.isPairingCodeExpired(generatedAt, start + 59999, 60000), false);
  assert.equal(authState.isPairingCodeExpired(generatedAt, start + 60000, 60000), true);
  assert.equal(authState.isPairingCodeExpired(null, start, 60000), true);
  assert.equal(authState.isPairingCodeExpired('not-a-date', start, 60000), true);
});
