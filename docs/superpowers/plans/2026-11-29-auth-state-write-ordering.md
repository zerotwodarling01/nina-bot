# Auth-State Write Ordering Implementation Plan

> **For agentic workers:** Execute task-by-task with the repository's Node.js test runner. Steps use checkbox syntax.

**Goal:** Make the Turso-backed Baileys auth state serialize writes, reuse one loaded state across reconnects, and flush pending writes on shutdown.

**Architecture:** Add a small process-local serial queue. The auth store routes both Signal-key transaction commits and credential snapshots through that queue; each key update remains one atomic interactive transaction using `Transaction.batch()`. The app creates the auth store once and drains it before closing the HTTP server.

**Tech Stack:** Node.js 24 ESM, built-in `node:test`, `@whiskeysockets/baileys` 7.0.0-rc14, `@libsql/client` ^0.18.0.

**Spec:** `docs/superpowers/specs/2026-11-29-auth-state-write-ordering-design.md`

## Global Constraints

- Keep `@whiskeysockets/baileys` at `7.0.0-rc14`.
- Keep `@libsql/client` at `^0.18.0`.
- Preserve BufferJSON serialization/revival and app-state key conversion.
- Never log or mutate raw auth values, key identifiers, or credentials beyond existing persistence.
- Do not clear or migrate Turso auth rows.
- Do not change command handling, pairing UI, or the .ping delay.

## Review Focus

- A rejected write must not poison the queue or silently skip later auth updates.
- A shutdown drain must include writes enqueued while the drain is already waiting.
- A failed transaction batch must roll back and preserve the original error.
- Empty key updates must not open a database transaction.
- Reconnect must reuse the in-memory auth state rather than create a second queue/store from a possibly stale database snapshot.

---

### Task 1: Add and test the serial write queue

**Files:**
- Create: `src/write-queue.js`
- Create: `test/write-queue.test.js`
- Modify: `package.json`

**Interfaces:**
- Produces: `createSerialWriteQueue() -> { enqueue(operation), drain(), pending }`
- `enqueue` returns the operation's own promise; queued failures are propagated to that caller but do not block later operations.
- `drain` resolves only after the queue becomes empty, including tasks added while it is draining.

- [ ] **Step 1: Write failing tests** for sequential execution, failure recovery, and drain including a write appended while draining.
- [ ] **Step 2: Run `npm test` and verify the new tests fail because the queue module is missing.**
- [ ] **Step 3: Implement the minimal serial queue in `src/write-queue.js`.**
- [ ] **Step 4: Add the `test` script (`node --test`) to `package.json`.**
- [ ] **Step 5: Run `npm test`; expect every queue test to pass.**

### Task 2: Serialize and instrument Turso auth persistence

**Files:**
- Modify: `src/auth-state.js`
- Create: `test/auth-state.test.js`

**Interfaces:**
- Produces: `createTursoAuthState({ db, BufferJSON, initAuthCreds, proto, logger })` for testable construction with injected dependencies.
- `useTursoAuthState(logger)` remains the app-facing initializer and supplies the real Baileys helpers and `getDatabase()`.
- The returned store adds `flushPendingWrites()` and read-only `pendingWrites`; existing `state` and `saveCreds()` remain available.

- [ ] **Step 1: Write failing tests** covering stored-credential loading, lazy key reads, atomic batch writes including deletes, serialization between key writes and credential writes, rollback after batch failure, and flush behavior.
- [ ] **Step 2: Run `npm test` and verify the auth-store tests fail against the current implementation.**
- [ ] **Step 3: Implement the injected factory and route `keys.set()` and `saveCreds()` through the same serial queue.**
- [ ] **Step 4: Use one `tx.batch(statements)` call per `keys.set()`, retain `commit()`, and roll back on failure without masking the original error.**
- [ ] **Step 5: Add metadata-only timing logs to load/get/set/save paths. Do not log IDs or values.**
- [ ] **Step 6: Run `npm test`; expect all queue and auth-store tests to pass.**

### Task 3: Reuse auth state and flush during shutdown

**Files:**
- Modify: `src/app.js`
- Test: existing queue/auth-store tests; syntax check for `src/app.js`

**Interfaces:**
- The app owns one auth-store instance for the process lifetime.
- Every socket reconnect receives that same `state` and `saveCreds`.
- Shutdown calls `flushPendingWrites()` before closing the HTTP server and does not force-exit on the success path.

- [ ] **Step 1: Implement single-instance auth-state initialization in `startWhatsApp()`; assign the shared store only after initial credential persistence succeeds.**
- [ ] **Step 2: Add a guarded, idempotent shutdown flow that ends the socket, drains pending auth writes, then closes the HTTP server. Retain a bounded forced-exit timeout for a stuck shutdown.**
- [ ] **Step 3: Run `npm test` and `node --check src/app.js` plus `node --check src/auth-state.js`.**
- [ ] **Step 4: Review the complete diff and verify no dependency versions, session values, or command behavior changed.**
