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
