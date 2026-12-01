import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const SUPPORTED_BAILEYS_VERSION = '7.0.0-rc13';
const ORIGINAL_UPLOAD_TIMEOUT_MS = 30_000;
const EXTENDED_UPLOAD_TIMEOUT_MS = 120_000;
const PAIRING_NOTIFICATION_GUARD =
  'link_code_companion_reg notification without pairing data, skipping';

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

export function patchBaileysPairingNotification(source) {
  if (source.includes(PAIRING_NOTIFICATION_GUARD)) return source;

  const handlerPattern =
    /(case 'link_code_companion_reg':\\s*const linkCodeCompanionReg = getBinaryNodeChild\\(node, 'link_code_companion_reg'\\);)/g;
  const matches = [...source.matchAll(handlerPattern)];

  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one link_code_companion_reg handler; found ${matches.length}. Refusing to patch.`
    );
  }

  const match = matches[0];
  const indentation = match[0].match(/\\n([ \\t]*)const linkCodeCompanionReg/)?.[1] ?? '';
  const guard = [
    `${indentation}if (!getBinaryNodeChildBuffer(linkCodeCompanionReg, 'primary_identity_pub')) {`,
    `${indentation}  logger.debug({ node }, '${PAIRING_NOTIFICATION_GUARD}');`,
    `${indentation}  break;`,
    `${indentation}}`
  ].join('\\n');

  return source.replace(match[0], `${match[0]}\\n${guard}`);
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
  const defaultsSource = await readFile(defaultsUrl, 'utf8');
  const patchedDefaults = patchBaileysUploadTimeout(defaultsSource);

  if (patchedDefaults !== defaultsSource) {
    await writeFile(defaultsUrl, patchedDefaults, 'utf8');
    console.log('Baileys pre-key upload timeout extended to 120 seconds.');
  } else {
    console.log('Baileys pre-key upload timeout is already 120 seconds.');
  }

  const messagesRecvUrl = new URL('lib/Socket/messages-recv.js', packageRoot);
  const messagesRecvSource = await readFile(messagesRecvUrl, 'utf8');
  const patchedMessagesRecv = patchBaileysPairingNotification(messagesRecvSource);

  if (patchedMessagesRecv !== messagesRecvSource) {
    await writeFile(messagesRecvUrl, patchedMessagesRecv, 'utf8');
    console.log('Baileys incomplete link-code notifications are safely ignored.');
  } else {
    console.log('Baileys incomplete link-code notification guard is already active.');
  }
}

const currentScriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentScriptPath) {
  await patchInstalledBaileys();
}
