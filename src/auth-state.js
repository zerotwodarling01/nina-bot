import { BufferJSON, initAuthCreds, proto } from "@whiskeysockets/baileys";
import { getAuthKeys, loadAuthState, saveAuthChanges } from "./database.js";

function encode(value) {
  return JSON.parse(JSON.stringify(value, BufferJSON.replacer));
}

function decode(value) {
  return JSON.parse(JSON.stringify(value), BufferJSON.reviver);
}

export async function createAuthState() {
  const snapshot = await loadAuthState();
  const creds = snapshot.creds ? decode(snapshot.creds) : initAuthCreds();

  if (!snapshot.creds) {
    await saveAuthChanges([{ scope: "creds", op: "set", value: encode(creds) }]);
  }

  let writeQueue = Promise.resolve();
  const persist = (changes) => {
    writeQueue = writeQueue.catch(() => {}).then(() => saveAuthChanges(changes));
    return writeQueue;
  };

  const keys = {
    get: async (type, ids) => {
      const stored = await getAuthKeys(type, ids);
      const result = {};
      for (const id of ids) {
        let value = stored[id];
        if (value !== undefined) {
          value = decode(value);
          if (type === "app-state-sync-key") {
            value = proto.Message.AppStateSyncKeyData.create(value);
          }
        }
        result[id] = value;
      }
      return result;
    },
    set: async (data) => {
      const changes = [];
      for (const [type, entries] of Object.entries(data || {})) {
        for (const [id, value] of Object.entries(entries || {})) {
          changes.push(value == null
            ? { scope: "keys", op: "delete", type, id }
            : { scope: "keys", op: "set", type, id, value: encode(value) });
        }
      }
      if (changes.length) await persist(changes);
    }
  };

  return {
    state: { creds, keys },
    saveCreds: () => persist([{ scope: "creds", op: "set", value: encode(creds) }])
  };
}
