# Workspace removal and the discard backups (DC-4f)

Status: accepted design note for DC-4f (`docs/design/discard-hunks.md`, sections 9.2 and 9.4: "only `releaseBackup`
(tier 4) and workspace removal (`remove`, tier 4) delete it"). Decided 2026-11-29. The code gets its own security review.

## 1. Decision: release, then prune, with no schema change

Removal erases a workspace's discard backups by **releasing every operation through the normal three release steps**
(intent, deletion, finalisation) and then **pruning every history unit**. Journal schema v22 already allows all of it:
- a workspace row is never deleted (removal ends at `REMOVED` and keeps the row), so the foreign key from
  `discard_operations` never blocks;
- once every operation of the workspace is released and terminal, every unit is prunable under v22's unit rule, and the
  delete triggers allow exactly that.

So there is **no v23**: v22 stays the frozen contract. If a bulk path is ever wanted, a v23 appended to
`JOURNAL_MIGRATIONS` would drop and re-create the relevant v22 triggers with an exception for a `REMOVING` workspace,
leaving v22's SQL and its hash pin untouched, with its own pin and a populated-v22 migration test. It is not planned.

## 2. The flow, inside the existing `remove`

`remove` stays tier 4 with main's native confirmation, and keeps its states `FINALISED` -> `REMOVING` -> `REMOVED`.

- **R0.** `REMOVING` is journalled first, as today. From then the workspace is not `READY`, so no discard, restore or
  release by any other path is admitted for it.
- **R1. Settle the one unresolved operation** (section 4.1 below).
- **R2. Release every operation whose release is `none`**, oldest first, one page of 50 at a time: the intent (one
  transaction, with the removal token as the approval, section 3), the deletion of every blob through the store, the
  finalisation (one transaction). Serially, so the one-unresolved-operation rule holds throughout.
- **R3. Prune** with `pruneOldestUnit` until it returns nothing.
- **R4.** The existing git removal, then `REMOVED`, with its `worktree.remove` row (section 6).

## 3. The removal token

The approval hook of each release in R2 is a **removal token**:
- **an unforgeable in-process capability**: an object created inside the remove flow and held in a module-private
  `WeakSet`, never a string or an id, never stored, logged or sent; the hook accepts only a token in that set;
- **bound** to `{ workspaceId, removalId }` (the removal id is a fresh CSPRNG id for that run);
- **re-checked inside each release intent's transaction**, from the journal in that same transaction: the workspace is
  still `REMOVING`, the operation belongs to that workspace, and that operation has not been released; anything else
  refuses and the intent rolls back;
- **invalid once the removal ends**, by success, failure or crash: the flow deletes it from the set in a `finally`.

**Recovery after a crash mints no token.** A restart finds the workspace `REMOVING` and re-runs R1 to R3 under that state
alone. What authorises recovery's releases is the removal's own journal state: `REMOVING` was written only after main's
tier-4 confirmation was consumed (section 4), and it is the only record of that consent. The recovery path is the only
caller allowed to release on `REMOVING` without a token; it is not reachable from any request.

## 4. Tier semantics and what the user is told

The removal's tier-4 native confirmation (`ChallengeManager.issue` in `packages/challenge/src/manager.ts`: `native = tier >= 4`;
`createApprovals` `issue` in `packages/daemon-host/src/gate/approvals.ts`: the native step) is what authorises the erase of **all** of the workspace's backups.
- **The text.** Main's remove dialog already exists. Its summary gains one closed line, from a count the journal gives at
  describe time: "N discard backups will be permanently erased (M bytes)." The numbers are counts only, never a path. The
  daemon supplies the counts (`retained()` for the workspace); main owns the wording and the dialog.
- **The ordering.** The count is read while the workspace is `FINALISED` (removal is offered only from there), and a
  `FINALISED` workspace admits no new discard or restore, since both need `READY`. So no operation can be created between
  describe and execute. As a second line, execute re-reads the count in the same transaction that writes `REMOVING`; if
  it differs from the confirmed one, the removal refuses (`changed`) and main asks again.

### 4.1 R1: an unresolved operation

- **A call still running** for that operation in this process refuses the removal with `operation_busy`; the user retries
  when it ends.
- **An ended call** (its final transaction failed, say) is settled now through the reconciled path, as at startup: a
  pending file `not_applied`, a replacing one `uncertain` with `consistentWith` from the observe port. A pending release is
  completed from its intent.
- **A stuck operation** (one whose observation fails or that stays `uncertain`) does not block removal. Settlement always
  ends the operation `reconciled`; an `uncertain` file is a terminal state and the removal accepts it. The file's bytes are
  the user's working tree, which `remove` deletes anyway; the backup is erased like any other.

## 5. Idempotence, concurrency and readers

- **A second removal call** for a workspace already `REMOVING` refuses as today (the workspace state guard); recovery is
  the only re-runner.
- **A concurrent `releaseBackup`** on an operation of the workspace is refused: it needs the journal's release intent, and
  the one-unresolved rule serialises it against R2's intent. Either the removal's intent commits first (the other call
  then finds the release pending or done and, being its own tier-4 decision, answers `released: true` once settled) or the
  other call's does (R2 then skips the operation, already pending or done, and completes it).
- **Readers.** `readBlob` answers truthfully throughout: `release_pending` while an operation's release is pending,
  `backup_released` once done. The recovery reads (`discardOperations`, `discardOperation`) stay served for a `FINALISED`
  or `REMOVING` workspace: they show the history truthfully until R3 prunes it. `restoreBackup` is refused for any
  workspace that is not `READY` (`workspace_not_ready`).

## 6. Cost, cancellation and audit

- **Cost.** Per operation: two small transactions and one overwrite, sync and unlink per blob. At the bound of 10,000
  operations that is about 20,000 transactions plus the blob work, which any design must do.
- **Cancellation.** The flow checks its cancellation signal between operations in R2 and between units in R3. A cancelled
  or interrupted removal leaves the workspace `REMOVING`, and recovery resumes it where it stopped: a done release is
  skipped, a pruned unit is gone, and a blob already removed is a no-op.
- **Audit.**
  - An operation that **holds bytes** (the real erase) gets its `worktree.release_backup` rows, `start` and `done`, as for
    an ordinary release.
  - Operations **without bytes** get no per-operation rows; neither does pruning. The removal's own `worktree.remove` row
    gains two closed counts, `releasedCount` (operations released by this removal) and `prunedCount` (operations pruned),
    and nothing else. The allowlist gains exactly those two keys.

## 7. Tests (DC-4f)

- **The token.** A token from one workspace is refused for another; a token is refused after `REMOVED`, after a fallback
  to `FINALISED`, and for an operation already released; a forged object (or a string) is refused; recovery releases with
  no token only while the workspace is `REMOVING`.
- **The confirmation.** The count shown is the journal's; a count changed between describe and execute refuses `changed`.
- **The flow.** A removal of 3 operations, one holding bytes, writes the bytes operation's `start` and `done` rows once and
  one `worktree.remove` row with `releasedCount` 3 and `prunedCount` 3; nothing is left in the store or the journal for
  the workspace.
- **Crashes.** Kills after R0, after an intent in R2, after a blob's removal in R2, and in R3; restart twice; the state is
  truthful each time and every row is written exactly once.
- **Concurrency.** A running discard call refuses the removal (`operation_busy`); a stuck `uncertain` operation does not;
  a concurrent `releaseBackup` is serialised; a second removal call is refused.
- **Readers.** `readBlob` during R2 answers `release_pending` or `backup_released`; the recovery reads stay served;
  `restoreBackup` answers `workspace_not_ready`.
- **Cancellation.** A cancel during R2 leaves `REMOVING`; recovery completes it.

DC-4c-3b checks only that a release with a token-style approval works for a `FINALISED` workspace.

## 8. Wiring the release in DC-4f (what the code built in DC-4c requires)

The release (`packages/daemon-host/src/discard/release.ts`) takes its approval as `ReleaseApproval.consume(operationId)`:
synchronous, called at most once per call, inside the intent's transaction, after the journal's own refusals and after the
start row. DC-4f wires it under these rules:
- **A synchronous spend in the transaction.** `ChallengeManager.consume` (`packages/challenge/src/manager.ts`) is
  asynchronous and runs an action callback; wiring it as `manager.consume(..., () => releaseBackup(id, { consume: () =>
  true }))` would spend the approval BEFORE the journal can refuse and put an always-true hook in production. DC-4f
  provides a synchronous spend that runs inside the intent's transaction (`createApprovals` checks the tier), or proves
  that its shape keeps both properties: no approval spent for a call the journal refuses, and no hook true by default.
- **No always-true hook outside tests.** A source pin refuses `consume: () => true` (and any constant-true hook) in shipped
  code; a test double is never reachable from production. The hook never re-enters the release (the release refuses
  re-entry: it starts only at the top level of the journal's handle).
- **The workspace binding.** `releaseBackup(operationId, approval)` takes no workspace, so the handler checks that the
  operation belongs to the request's workspace (`id`) before calling it; another workspace's operation is
  `operation_not_found`.
- **One registry for `running`.** Live settlement (`settleWorkspace(workspaceId, running)`) refuses a workspace whose call
  still runs: `running` reads one registry of every in-flight discard, restore and release of the process, entered before
  the core's first effect and left in a `finally`.
- **`ready()` on every call.** The serving predicate checks the settlement's `ready()` (the sweep done, the store live, the
  startup settlement complete) on each call, not only at startup.
- **One core and one release per backup store.** The core's in-flight set and the release's join of concurrent
  completions live in one instance each; two instances over one store would undercount orphans and race removals. The
  one release instance is shared by the settlement, every handler and the removal flow, and is built with
  `journalTx(db)` over the journal's own handle.
- **The removal token** (section 3): an unforgeable in-process capability, re-checked inside each release intent's
  transaction, invalid once the removal ends. **Recovery mints nothing:** a restart completes recorded intents
  (`completePending`, which asks no approval and starts nothing) and re-runs R1 to R3 under `REMOVING` alone.
- **Audit granularity** (section 6): `releaseBackup` always writes per-operation start and done rows; the removal's
  summary for operations without bytes needs a removal-only path that writes none, which DC-4f adds.
