import {
  BufferJSON,
  initAuthCreds,
  proto
} from '@whiskeysockets/baileys';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { getDatabase } from './database.js';

function getEncryptionKey() {
  const value = process.env.AUTH_ENCRYPTION_KEY;
  if (!value) throw new Error('AUTH_ENCRYPTION_KEY não configurada.');

  const key = Buffer.from(value, 'base64');
  if (key.length !== 32) {
    throw new Error('AUTH_ENCRYPTION_KEY precisa ser uma chave Base64 de 32 bytes.');
  }
  return key;
}

function encrypt(value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  const encrypted = Buffer.concat([
    cipher.update(value, 'utf8'),
    cipher.final()
  ]);
  const tag = cipher.getAuthTag();

  return [
    'v1',
    iv.toString('base64'),
    tag.toString('base64'),
    encrypted.toString('base64')
  ].join(':');
}

function decrypt(value) {
  const [version, ivText, tagText, dataText] = value.split(':');
  if (version !== 'v1' || !ivText || !tagText || !dataText) {
    throw new Error('Formato de credencial inválido no Turso.');
  }

  const decipher = createDecipheriv(
    'aes-256-gcm',
    getEncryptionKey(),
    Buffer.from(ivText, 'base64')
  );
  decipher.setAuthTag(Buffer.from(tagText, 'base64'));

  return Buffer.concat([
    decipher.update(Buffer.from(dataText, 'base64')),
    decipher.final()
  ]).toString('utf8');
}

function serialize(value) {
  return encrypt(JSON.stringify(value, BufferJSON.replacer));
}

function deserialize(value) {
  return JSON.parse(decrypt(value), BufferJSON.reviver);
}

export async function useTursoAuthState() {
  const db = getDatabase();

  const result = await db.execute({
    sql: 'SELECT value FROM bot_auth WHERE id = ?',
    args: ['creds']
  });

  const creds = result.rows.length
    ? deserialize(result.rows[0].value)
    : initAuthCreds();

  const keys = {
    async get(type, ids) {
      if (!ids.length) return {};

      const placeholders = ids.map(() => '?').join(',');
      const result = await db.execute({
        sql: `SELECT id, value FROM bot_auth WHERE id IN (${placeholders})`,
        args: ids.map(id => `key:${type}:${id}`)
      });

      const data = {};
      for (const row of result.rows) {
        const id = row.id.slice(`key:${type}:`.length);
        let value = deserialize(row.value);

        if (type === 'app-state-sync-key' && value) {
          value = proto.Message.AppStateSyncKeyData.fromObject(value);
        }

        data[id] = value;
      }
      return data;
    },

    async set(data) {
      const tx = await db.transaction('write');
      try {
        for (const [type, entries] of Object.entries(data)) {
          for (const [id, value] of Object.entries(entries ?? {})) {
            const key = `key:${type}:${id}`;

            if (value == null) {
              await tx.execute({
                sql: 'DELETE FROM bot_auth WHERE id = ?',
                args: [key]
              });
            } else {
              await tx.execute({
                sql: `INSERT INTO bot_auth (id, value, updated_at)
                      VALUES (?, ?, CURRENT_TIMESTAMP)
                      ON CONFLICT(id) DO UPDATE SET
                        value = excluded.value,
                        updated_at = CURRENT_TIMESTAMP`,
                args: [key, serialize(value)]
              });
            }
          }
        }
        await tx.commit();
      } catch (error) {
        await tx.rollback();
        throw error;
      }
    },

    async clear() {
      await db.execute("DELETE FROM bot_auth WHERE id LIKE 'key:%'");
    }
  };

  return {
    state: { creds, keys },
    async saveCreds() {
      await db.execute({
        sql: `INSERT INTO bot_auth (id, value, updated_at)
              VALUES ('creds', ?, CURRENT_TIMESTAMP)
              ON CONFLICT(id) DO UPDATE SET
                value = excluded.value,
                updated_at = CURRENT_TIMESTAMP`,
        args: [serialize(creds)]
      });
    }
  };
}
