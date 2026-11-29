import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const SUPPORTED_BAILEYS_VERSION = '7.0.0-rc13';
const ORIGINAL_UPLOAD_TIMEOUT_MS = 30_000;
const EXTENDED_UPLOAD_TIMEOUT_MS = 120_000;

export function patchBaileysUploadTimeout(source) {
  const declarationPattern = /((?:export\\s+)?const\\s+UPLOAD_TIMEOUT\\s*=\\s*)(\\d+)\\b/g;
  const matches = [...source.matchAll(declarationPattern)];

  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one Baileys UPLOAD_TIMEOUT declaration; found ${matches.length}.`
    );
  }

  const currentTimeout = Number(matches[0][2]);
  if (currentTimeout === EXTENDED_UPLOAD_TIMEOUT_MS) return source;

  if (currentTimeout !== ORIGINAL_UPLOAD_TIMEOUT_MS) {
    throw new Error(
      `Unexpected Baileys UPLOAD_TIMEOUT value: ${currentTimeout}. Refusing to patch.`
    );
  }

  return source.replace(
    matches[0][0],
    `${matches[0][1]}${EXTENDED_UPLOAD_TIMEOUT_MS}`
  );
}

async function patchInstalledBaileys() {
  const packageRoot = new URL('../node_modules/@whiskeysockets/baileys/', import.meta.url);
  const packageMetadata = JSON.parse(
    await readFile(new URL('package.json', packageRoot), 'utf8')
  );

  if (packageMetadata.version !== SUPPORTED_BAILEYS_VERSION) {
    throw new Error(
      `Expected @whiskeysockets/baileys@${SUPPORTED_BAILEYS_VERSION}; found ${packageMetadata.version}.`
    );
  }

  const defaultsUrl = new URL('lib/Defaults/index.js', packageRoot);
  const source = await readFile(defaultsUrl, 'utf8');
  const patched = patchBaileysUploadTimeout(source);

  if (patched !== source) {
    await writeFile(defaultsUrl, patched, 'utf8');
    console.log('Baileys pre-key upload timeout extended to 120 seconds.');
  } else {
    console.log('Baileys pre-key upload timeout is already 120 seconds.');
  }
}

const currentScriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentScriptPath) {
  await patchInstalledBaileys();
}
