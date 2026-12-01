import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const SUPPORTED_BAILEYS_VERSION = '7.0.0-rc13';
const ORIGINAL_UPLOAD_TIMEOUT_MS = 30_000;
const EXTENDED_UPLOAD_TIMEOUT_MS = 120_000;
const PAIRING_NOTIFICATION_GUARD =
  'link_code_companion_reg notification without pairing data, skipping';

export function patchBaileysUploadTimeout(source) {
  const declarationPattern = /((?:export\s+)?const\s+UPLOAD_TIMEOUT\s*=\s*)(\d+)\b/g;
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
    /(case 'link_code_companion_reg':\s*const linkCodeCompanionReg = getBinaryNodeChild\(node, 'link_code_companion_reg'\);)/g;
  const matches = [...source.matchAll(handlerPattern)];

  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one link_code_companion_reg handler; found ${matches.length}. Refusing to patch.`
    );
  }

  const match = matches[0];
  const indentation = match[0].match(/\n([ \t]*)const linkCodeCompanionReg/)?.[1] ?? '';
  const guard = [
    `${indentation}if (!getBinaryNodeChildBuffer(linkCodeCompanionReg, 'primary_identity_pub')) {`,
    `${indentation}  logger.debug({ node }, '${PAIRING_NOTIFICATION_GUARD}');`,
    `${indentation}  break;`,
    `${indentation}}`
  ].join('\n');

  return source.replace(match[0], `${match[0]}\n${guard}`);
}


export function patchBaileysPairingCodeRequest(source) {
  const successMarker = 'Timed out waiting for pairing code response';
  if (source.includes(successMarker)) return source;

  const startMarker =
    'const requestPairingCode = async (phoneNumber, customPairingCode) => {';
  const endMarker = 'async function generatePairingKey() {';
  const startCount = source.split(startMarker).length - 1;
  const endCount = source.split(endMarker).length - 1;

  if (startCount !== 1 || endCount !== 1) {
    throw new Error(
      `Expected one Baileys requestPairingCode and generatePairingKey boundary; found ${startCount} and ${endCount}. Refusing to patch.`
    );
  }

  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  if (end < 0) {
    throw new Error('Baileys pairing-code function boundary is invalid. Refusing to patch.');
  }

  const functionStart = source.lastIndexOf('\\n', end);
  const endAt = functionStart >= start ? functionStart : end;

  const patchedFunction = [
    'const requestPairingCode = async (phoneNumber, customPairingCode) => {',
    '  const pairingCode = customPairingCode ?? bytesToCrockford(randomBytes(5));',
    '  if (customPairingCode && customPairingCode?.length !== 8) {',
    "    throw new Error('Custom pairing code must be exactly 8 chars');",
    '  }',
    '  authState.creds.pairingCode = pairingCode;',
    "  const jid = jidEncode(phoneNumber, 's.whatsapp.net');",
    '  try {',
    '    const result = await query({',
    "      tag: 'iq',",
    '      attrs: {',
    '        to: S_WHATSAPP_NET,',
    "        type: 'set',",
    "        id: generateMessageTag(),",
    "        xmlns: 'md'",
    '      },',
    '      content: [',
    '        {',
    "          tag: 'link_code_companion_reg',",
    '          attrs: {',
    '            jid,',
    "            stage: 'companion_hello',",
    "            should_show_push_notification: 'true'",
    '          },',
    '          content: [',
    '            {',
    "              tag: 'link_code_pairing_wrapped_companion_ephemeral_pub',",
    '              attrs: {},',
    '              content: await generatePairingKey()',
    '            },',
    '            {',
    "              tag: 'companion_server_auth_key_pub',",
    '              attrs: {},',
    '              content: authState.creds.noiseKey.public',
    '            },',
    '            {',
    "              tag: 'companion_platform_id',",
    '              attrs: {},',
    '              content: getCompanionPlatformId(browser)',
    '            },',
    '            {',
    "              tag: 'companion_platform_display',",
    '              attrs: {},',
    '              content: `${browser[1]} (${browser[0]})`',
    '            },',
    '            {',
    "              tag: 'link_code_pairing_nonce',",
    '              attrs: {},',
    "              content: '0'",
    '            }',
    '          ]',
    '        }',
    '      ]',
    '    });',
    '    if (!result) {',
    "      throw new Boom('Timed out waiting for pairing code response', { statusCode: DisconnectReason.timedOut });",
    '    }',
    '  } catch (error) {',
    '    if (authState.creds.pairingCode === pairingCode) {',
    '      authState.creds.pairingCode = undefined;',
    '    }',
    '    throw error;',
    '  }',
    "  authState.creds.me = { id: jid, name: '~' };",
    "  ev.emit('creds.update', authState.creds);",
    '  return pairingCode;',
    '};'
  ].join('\\n');

  return source.slice(0, start) + patchedFunction + '\\n' + source.slice(endAt);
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

  const socketUrl = new URL('lib/Socket/socket.js', packageRoot);
  const socketSource = await readFile(socketUrl, 'utf8');
  const patchedSocket = patchBaileysPairingCodeRequest(socketSource);

  if (patchedSocket !== socketSource) {
    await writeFile(socketUrl, patchedSocket, 'utf8');
    console.log('Baileys pairing-code requests now wait for WhatsApp acknowledgement.');
  } else {
    console.log('Baileys pairing-code acknowledgement guard is already active.');
  }
}

const currentScriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentScriptPath) {
  await patchInstalledBaileys();
}
