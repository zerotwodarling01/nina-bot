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

test('installed Baileys skips incomplete link-code registration notifications', async () => {
  const { readFile } = await import('node:fs/promises');
  const packageRoot = new URL('../node_modules/@whiskeysockets/baileys/', import.meta.url);
  const source = await readFile(
    new URL('lib/Socket/messages-recv.js', packageRoot),
    'utf8'
  );

  assert.match(source, /link_code_companion_reg notification without pairing data, skipping/);
});
