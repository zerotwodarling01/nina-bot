import { BufferJSON, initAuthCreds, proto } from '@whiskeysockets/baileys';
import { randomUUID } from 'node:crypto';

function parseStoredJson(json) {
  return JSON.parse(json, BufferJSON.reviver);
}

function serializeBaileysValue(value) {
  return JSON.stringify(value, BufferJSON.replacer);
}

function mapKey(type, id) {
  return `${type}\u0000${id}`;
}

export class RemoteAuthStore {
  constructor(request) {
    this.request = request;
    this.creds = null;
    this.keyCache = new Map();
    this.writeQueue = Promise.resolve();
    this.pendingWrites = 0;

    this.keys = {
      get: async (type, ids) => {
        await this.writeQueue;
        const result = {};
        for (const id of ids) {
          let value = this.keyCache.get(mapKey(type, id)) ?? null;
          if (type === 'app-state-sync-key' && value) {
            value = proto.Message.AppStateSyncKeyData.fromObject(value);
          }
          result[id] = value;
        }
        return result;
      },
      set: data => this.enqueue(async () => {
        const changes = [];
        const updates = [];
        for (const [type, entries] of Object.entries(data)) {
          for (const [id, value] of Object.entries(entries || {})) {
            changes.push({
              kind: 'key', type, id,
              json: value == null ? null : serializeBaileysValue(value)
            });
            updates.push({ type, id, value });
          }
        }
        if (!changes.length) return;
        await this.request('apply', { batchId: randomUUID(), changes });
        for (const item of updates) {
          const key = mapKey(item.type, item.id);
          if (item.value == null) this.keyCache.delete(key);
          else this.keyCache.set(key, item.value);
        }
      })
    };
  }

  enqueue(task) {
    this.pendingWrites++;
    const operation = this.writeQueue.then(task);
    this.writeQueue = operation.catch(() => {});
    return operation.finally(() => { this.pendingWrites--; });
  }

  async load() {
    const store = this;
    const snapshot = await this.request('snapshot');
    this.creds = snapshot.creds ? parseStoredJson(snapshot.creds) : initAuthCreds();
    this.keyCache.clear();
    for (const entry of snapshot.keys || []) {
      this.keyCache.set(mapKey(entry.type, entry.id), parseStoredJson(entry.json));
    }
    if (!snapshot.creds) await this.saveCreds();
    console.log(`[Auth] loaded ${this.keyCache.size} keys into Nina server RAM`);
    return {
      state: { creds: this.creds, keys: this.keys },
      saveCreds: () => this.saveCreds(),
      flushPendingWrites: () => this.flushPendingWrites(),
      get pendingWrites() { return store.pendingWrites; }
    };
  }

  saveCreds() {
    return this.enqueue(async () => {
      await this.request('apply', {
        batchId: randomUUID(),
        changes: [{ kind: 'creds', json: serializeBaileysValue(this.creds) }]
      });
    });
  }

  reset() {
    return this.enqueue(async () => {
      await this.request('reset');
      this.creds = null;
      this.keyCache.clear();
    });
  }

  flushPendingWrites() {
    return this.writeQueue;
  }
}
