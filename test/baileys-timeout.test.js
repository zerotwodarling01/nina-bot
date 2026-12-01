import test from 'node:test';
import assert from 'node:assert/strict';
import { patchBaileysUploadTimeout } from '../scripts/patch-baileys-timeout.js';
import * as patchModule from '../scripts/patch-baileys-timeout.js';

test('extends the upstream 30-second pre-key timeout to 120 seconds', () => {
  const source = [
    'export const MIN_PREKEY_COUNT = 5;',
    'export const UPLOAD_TIMEOUT = 30000; // 30 seconds'
  ].join('\n');

  const patched = patchBaileysUploadTimeout(source);

  assert.match(patched, /UPLOAD_TIMEOUT = 120000/);
  assert.match(patched, /MIN_PREKEY_COUNT = 5/);
});

test('does not change a package that is already patched', () => {
  const source = 'export const UPLOAD_TIMEOUT = 120000;';
  assert.equal(patchBaileysUploadTimeout(source), source);
});

test('fails closed when the upstream timeout changes unexpectedly', () => {
  const source = 'export const UPLOAD_TIMEOUT = 45000;';
  assert.throws(
    () => patchBaileysUploadTimeout(source),
    /Unexpected Baileys UPLOAD_TIMEOUT value: 45000/
  );
});

test('fails closed when the upstream declaration is missing or duplicated', () => {
  assert.throws(
    () => patchBaileysUploadTimeout('export const OTHER_TIMEOUT = 30000;'),
    /found 0/
  );
  assert.throws(
    () => patchBaileysUploadTimeout(
      'export const UPLOAD_TIMEOUT = 30000;\nexport const UPLOAD_TIMEOUT = 30000;'
    ),
    /found 2/
  );
});


test('installed Baileys is rc13 and the postinstall patch is active', async () => {
  const { readFile } = await import('node:fs/promises');
  const packageRoot = new URL('../node_modules/@whiskeysockets/baileys/', import.meta.url);
  const metadata = JSON.parse(
    await readFile(new URL('package.json', packageRoot), 'utf8')
  );
  const defaults = await readFile(
    new URL('lib/Defaults/index.js', packageRoot),
    'utf8'
  );

  assert.equal(metadata.version, '7.0.0-rc13');
  assert.ok(defaults.includes('export const UPLOAD_TIMEOUT = 120000;'));
});

test('installed Baileys exports the socket factory and live WA version helper', async () => {
  const baileys = await import('@whiskeysockets/baileys');

  assert.equal(typeof baileys.default, 'function');
  assert.equal(typeof baileys.fetchLatestBaileysVersion, 'function');
});


function getPairingNotificationPatcher() {
  const patcher = patchModule.patchBaileysPairingNotification;
  assert.equal(typeof patcher, 'function');
  return patcher;
}

test('skips incomplete link-code notifications before reading cryptographic buffers', () => {
  const patchBaileysPairingNotification = getPairingNotificationPatcher();
  const source = [
    'function processNotification(node) {',
    '  switch (node.type) {',
    "    case 'link_code_companion_reg':",
    "      const linkCodeCompanionReg = getBinaryNodeChild(node, 'link_code_companion_reg');",
    "      const ref = toRequiredBuffer(getBinaryNodeChildBuffer(linkCodeCompanionReg, 'link_code_pairing_ref'));",
    '      return ref;',
    "    case 'privacy_token':",
    "      return 'privacy';",
    '  }',
    '}'
  ].join('\n');

  const patched = patchBaileysPairingNotification(source);
  const calls = [];
  const handler = new Function(
    'getBinaryNodeChild',
    'getBinaryNodeChildBuffer',
    'toRequiredBuffer',
    'logger',
    `${patched}; return processNotification;`
  )(
    () => ({}),
    (_node, name) => {
      calls.push(name);
      return name === 'primary_identity_pub' ? undefined : Buffer.from('ref');
    },
    value => {
      if (!value) throw new Error('Invalid buffer');
      return value;
    },
    { debug() {} }
  );

  assert.equal(handler({ type: 'link_code_companion_reg' }), undefined);
  assert.deepEqual(calls, ['primary_identity_pub']);
  assert.equal(handler({ type: 'privacy_token' }), 'privacy');
});

test('does not patch the link-code notification guard twice', () => {
  const patchBaileysPairingNotification = getPairingNotificationPatcher();
  const source = [
    "case 'link_code_companion_reg':",
    "  const linkCodeCompanionReg = getBinaryNodeChild(node, 'link_code_companion_reg');",
    "  const ref = toRequiredBuffer(getBinaryNodeChildBuffer(linkCodeCompanionReg, 'link_code_pairing_ref'));"
  ].join('\n');
  const patched = patchBaileysPairingNotification(source);

  assert.equal(patchBaileysPairingNotification(patched), patched);
});

test('fails closed when the link-code notification structure changes', () => {
  const patchBaileysPairingNotification = getPairingNotificationPatcher();
  assert.throws(
    () => patchBaileysPairingNotification("case 'link_code_companion_reg': break;"),
    /Expected exactly one link_code_companion_reg handler/
  );
});

test('installed Baileys pairing-code method waits for WhatsApp IQ acknowledgement', async () => {
  const { readFile } = await import('node:fs/promises');
  const packageRoot = new URL('../node_modules/@whiskeysockets/baileys/', import.meta.url);
  const source = await readFile(
    new URL('lib/Socket/socket.js', packageRoot),
    'utf8'
  );

  assert.match(source, /Timed out waiting for pairing code response/);
  assert.ok(source.includes('const result = await query({'));
}); 

test('installed Baileys skips incomplete link-code registration notifications', async () => {
  const { readFile } = await import('node:fs/promises');
  const packageRoot = new URL('../node_modules/@whiskeysockets/baileys/', import.meta.url);
  const source = await readFile(
    new URL('lib/Socket/messages-recv.js', packageRoot),
    'utf8'
  );

  assert.match(source, /link_code_companion_reg notification without pairing data, skipping/);
});


function makePairingCodeFixture(patchBaileysPairingCodeRequest, query) {
  const source = [
    "const requestPairingCode = async (phoneNumber, customPairingCode) => {",
    "  const pairingCode = customPairingCode ?? bytesToCrockford(randomBytes(5));",
    "  if (customPairingCode && customPairingCode?.length !== 8) {",
    "    throw new Error('Custom pairing code must be exactly 8 chars');",
    "  }",
    "  authState.creds.pairingCode = pairingCode;",
    "  authState.creds.me = { id: jidEncode(phoneNumber, 's.whatsapp.net'), name: '~' };",
    "  ev.emit('creds.update', authState.creds);",
    "  await sendNode({ tag: 'iq', attrs: { to: S_WHATSAPP_NET, type: 'set', id: generateMessageTag(), xmlns: 'md' }, content: [{ tag: 'link_code_companion_reg', attrs: { jid: authState.creds.me.id, stage: 'companion_hello', should_show_push_notification: 'true' }, content: [{ tag: 'link_code_pairing_wrapped_companion_ephemeral_pub', attrs: {}, content: await generatePairingKey() }] }] });",
    "  return authState.creds.pairingCode;",
    "};",
    "async function generatePairingKey() { return Buffer.alloc(32); }"
  ].join('\n');
  const patched = patchBaileysPairingCodeRequest(source);
  const authState = { creds: { pairingEphemeralKeyPair: {}, noiseKey: { public: Buffer.alloc(32) } } };
  const events = [];
  const socket = new Function(
    'authState', 'ev', 'query', 'sendNode', 'jidEncode', 'generatePairingKey',
    'S_WHATSAPP_NET', 'Boom', 'DisconnectReason', 'bytesToCrockford', 'randomBytes', 'generateMessageTag', 'getCompanionPlatformId', 'browser',
    patched + '\nreturn requestPairingCode;'
  )(
    authState,
    { emit: (...args) => events.push(args) },
    query,
    () => { throw new Error('sendNode must not be used for pairing-code requests'); },
    (phone, domain) => phone + '@' + domain,
    async () => Buffer.alloc(32),
    's.whatsapp.net',
    class Boom extends Error {
      constructor(message, options) { super(message); this.output = { statusCode: options.statusCode }; }
    },
    { timedOut: 408 },
    () => 'ABCDEFGH',
    () => Buffer.alloc(5),
    () => 'pair-tag',
    () => '1',
    ['Mac OS', 'Chrome', '14.4.1']
  );
  return { socket, authState, events };
}

function getPairingCodePatcher() {
  const patcher = patchModule.patchBaileysPairingCodeRequest;
  assert.equal(typeof patcher, 'function');
  return patcher;
}

test('returns a pairing code only after WhatsApp acknowledges companion_hello', async () => {
  const patcher = getPairingCodePatcher();
  let requestNode;
  const { socket, authState, events } = makePairingCodeFixture(patcher, async node => {
    requestNode = node;
    assert.equal(authState.creds.me, undefined);
    return { tag: 'iq', attrs: { type: 'result' } };
  });
  const code = await socket('5511999999999', 'ABC12345');
  assert.equal(code, 'ABC12345');
  assert.equal(authState.creds.me.id, '5511999999999@s.whatsapp.net');
  assert.equal(requestNode.attrs.type, 'set');
  assert.equal(requestNode.attrs.id, 'pair-tag');
  assert.deepEqual(events, [['creds.update', authState.creds]]);
});

test('does not return a rejected pairing code or persist an unaccepted me identity', async () => {
  const patcher = getPairingCodePatcher();
  const { socket, authState, events } = makePairingCodeFixture(patcher, async () => { throw new Error('bad-request'); });
  await assert.rejects(socket('5511999999999', 'ABC12345'), /bad-request/);
  assert.equal(authState.creds.pairingCode, undefined);
  assert.equal(authState.creds.me, undefined);
  assert.deepEqual(events, []);
});

test('does not return a pairing code when WhatsApp gives no IQ response', async () => {
  const patcher = getPairingCodePatcher();
  const { socket, authState } = makePairingCodeFixture(patcher, async () => undefined);
  await assert.rejects(socket('5511999999999', 'ABC12345'), /Timed out waiting for pairing code response/);
  assert.equal(authState.creds.pairingCode, undefined);
  assert.equal(authState.creds.me, undefined);
});
