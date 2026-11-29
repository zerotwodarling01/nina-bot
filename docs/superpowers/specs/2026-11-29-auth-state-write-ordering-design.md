# Auth-State Write Ordering Design

**Date:** 2026-11-29

## Intent

Make the Nina Bot's Baileys authentication state safer to persist in Turso during message traffic, reconnects, and process shutdown. The change must preserve the existing WhatsApp session and the current Baileys version.

## Current behavior and evidence

- `src/auth-state.js` loads credentials from Turso each time `startWhatsApp()` is called, and performs key writes with one `tx.execute()` per key inside a write transaction.
- `creds.update` starts `saveCreds()` without coordinating it with other key or credential writes.
- `src/app.js` reconnects by calling `startWhatsApp()` again, which creates a new auth-state object from the database.
- Shutdown ends the socket and closes the HTTP server without explicitly waiting for auth-state writes.

Baileys v7.0.0-rc14 already wraps the supplied Signal key store with its own transaction capability. Its transaction commit calls the backing store's `set()` with the accumulated mutations. The application should preserve that contract rather than add a competing Baileys transaction or cache layer.

## Goals

- Serialize all writes performed by this process to the auth table, including Signal-key transactions and credential snapshots.
- Keep all Signal-key changes in one atomic Turso transaction, using the transaction batch API for the statements in that write.
- Keep one auth-state instance in memory for the process lifetime and reuse it across socket reconnects.
- Expose a drain operation and await it during graceful shutdown.
- Add safe diagnostics for operation type, key count/type, queue wait, duration, and failures. Never log key IDs, credential values, message contents, tokens, or serialized auth data.
- Add automated tests for ordering, failure recovery, batching, and draining.

## Non-goals

- Do not change the Baileys version, pairing flow, WhatsApp session, command behavior, or HTTP panel.
- Do not clear, migrate, or rewrite existing Turso rows.
- Do not add a cache in front of the Signal key store in this change. A cache can hold values before the backing write succeeds, which would complicate diagnosis of persistence failures.
- Do not claim that serialization alone fixes all decrypt failures; it makes the persistence path deterministic and observable.

## Approaches

1. **Logging only:** preserves current concurrency and can identify slow operations, but does not prevent overlapping writes from racing.
2. **One process-local write queue (chosen):** coordinates key and credential writes, keeps each key update atomic with a transaction batch, reuses the loaded state on reconnect, and drains before shutdown. It is a small change at the existing persistence boundary.
3. **Add Baileys' cache wrapper or replace the auth architecture:** broader behavior changes and additional cache consistency concerns; not justified before observing the queued persistence path.

## Constraints

- Keep `@whiskeysockets/baileys` pinned to `7.0.0-rc14`.
- Keep `@libsql/client` on the existing `^0.18.0` range.
- Preserve `BufferJSON.replacer`, `BufferJSON.reviver`, and app-state key reconstruction.
- Do not modify or expose existing authentication data.
- Continue using `npm start` and `src/app.js` as the entry point.

## Acceptance

Automated tests show that queued writes never overlap, a failed write does not block later writes, key changes are committed as one transaction batch, and drain waits for all queued operations. Static checks confirm the app still parses and the diff changes only the auth persistence/lifecycle path plus its tests and documentation.
