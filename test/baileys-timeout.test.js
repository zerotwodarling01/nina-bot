import test from 'node:test';
import assert from 'node:assert/strict';
import { patchBaileysUploadTimeout } from '../scripts/patch-baileys-timeout.js';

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
