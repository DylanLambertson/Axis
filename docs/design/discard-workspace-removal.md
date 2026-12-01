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

- **R0.** A discard or restore call still running in the workspace refuses the removal (`operation_busy`) before
  anything changes. Then `REMOVING` is journalled, as today, in a transaction that also counts the backups again against
  the confirmed counts (section 4). From then the workspace is not `READY`, so no discard or restore is admitted for it.
- **Git.** The existing git removal.
- **R1. Settle the one unresolved operation** (section 4.1 below).
- **R2. Release every discard whose release is not done**, oldest first: the intent (one transaction, with the removal
  token as the approval, section 3), the deletion of every blob through the store, the finalisation (one transaction).
  An intent already recorded (a release call's, an interrupted removal's) is completed. Serially, so the
  one-unresolved-operation rule holds throughout.
- **R3. Prune** with `pruneOldestUnit` until it returns nothing.
- **R4.** `REMOVED`, with its `worktree.remove` row (section 6).

**Why the erase comes AFTER git's removal** (a departure from this note's first order, R1 to R3 before git, decided
2026-11-30). A git removal can be refused with the worktree intact (a dirty-confirmation mismatch, drift); `remove` then
goes back to `FINALISED`. With the erase first, that path would leave a `FINALISED` workspace whose backups are gone
although the removal the user consented to never happened. Erasing after git's removal is safe: the backups of a
workspace whose worktree no longer exists cannot be restored (a restore needs the tree), so erasing them late loses
nothing. A crash between git's removal and the erase leaves `REMOVING` with no worktree, and recovery erases (section 3).

**A removal longer than one call.** Each call erases for at most 20 seconds (under `remove`'s 30 s deadline), its
progress committed operation by operation. With more left it answers `{ id, state: "REMOVING", reason:
"removal_in_progress" }`: not an error, shown as "Removal in progress. Run it again to continue." The next `remove` of
the `REMOVING` workspace, under its OWN fresh tier-4 confirmation (never the first call's), continues where it stopped:
git's removal unless it is PROVEN done (the recorded path absent AND git no longer having it: no listed entry at that
path, on its branch or with its managed id, and no admin directory holding its id, so a moved worktree counts; a worktree that merely
cannot be located needs attention and nothing is erased), then the rest of the erase. A failure goes back to
`FINALISED` only when it came before the erase started (git's removal refused, say); once the erase has started the
workspace stays `REMOVING`, whatever else is true. `list` shows such a workspace with the state `REMOVING` (the wire
state set is `READY`, `FINALISED`, `REMOVING`, `CLEANED`), and a client shows the same closed text for it. The clients'
parsers are strict (an unknown state rejects the list), so the protocol, the daemon, shell-core and the Code OSS overlay's
mirror change together; an older client rejects a list holding `REMOVING` by design (none is deployed).

## 3. The removal token

The approval hook of each release in R2 is a **removal token**:
- **an unforgeable in-process capability**: an object created inside the remove flow and held in a module-private
  `WeakSet`, never a string or an id, never stored, logged or sent; the hook accepts only a token in that set;
- **bound** to `{ workspaceId, removalId }` (the removal id is a fresh CSPRNG id for that run);
- **re-checked inside each release intent's transaction**, from the journal in that same transaction: the workspace is
  still `REMOVING`, the operation belongs to that workspace, and that operation has not been released; anything else
  refuses and the intent rolls back;
- **invalid once the removal ends**, by success, failure or crash: the flow deletes it from the set in a `finally`.

**Recovery after a crash mints no token.** A restart finds the workspace `REMOVING`, and when its git removal is done (its
recorded path is absent AND git no longer lists it; not merely "cannot be located") re-runs R1 to R3 under that state
alone, then records `REMOVED` with its row. Each workspace is recovered on its own: one that fails is logged with a
closed word and left for the next start, and the others go on. A
`REMOVING` workspace whose worktree is still in place is left alone (git's removal did not happen, so nothing is erased):
reconcile reports it, and the next `remove` resumes it. What authorises recovery's releases is the removal's own journal state: `REMOVING` was written only after main's
tier-4 confirmation was consumed (section 4), and it is the only record of that consent. The recovery path is the only
caller allowed to release on `REMOVING` without a token; it is not reachable from any request.

## 4. Tier semantics and what the user is told

The removal's tier-4 native confirmation (`ChallengeManager.issue` in `packages/challenge/src/manager.ts`: `native = tier >= 4`;
`createApprovals` `issue` in `packages/daemon-host/src/gate/approvals.ts`: the native step) is what authorises the erase of **all** of the workspace's backups.
- **The text.** Main's remove dialog shows the daemon's summary line. When the workspace has backups, the line STARTS with
  "N discard backups will be permanently erased (M bytes)." (counts only, never a path), then the existing dirty counts;
  the rest is cut at its own end so the count is never cut (the line gets the summary's full 192 units). A resumed
  removal whose worktree is gone shows "Removal in progress: N discard backups will be permanently erased (M bytes)."
- **The binding.** `remove`'s content digest covers the dirty scan's fingerprint (or the removal in progress) AND the
  backups' count and bytes, so the manager's own content check at execute refuses a confirmation shown with other
  numbers. (Its discard capability stays bound to the scan's own fingerprint, recorded with the digest.)
- **The ordering.** The count is read while the workspace is `FINALISED` (removal is offered only from there), and a
  `FINALISED` workspace admits no new discard or restore, since both need `READY`. So no operation can be created between
  describe and execute. As a second line, the counts the content hook confirmed are handed to `remove` under the same
  project mutex and compared with the journal in the transaction that writes `REMOVING`; a difference refuses
  (`backups_changed`) and the user confirms again.

### 4.1 R1: an unresolved operation

- **A call still running** for that operation in this process refuses the removal with `operation_busy`; the user retries
  when it ends.
- **An ended call** (its final transaction failed, say) is settled now through the reconciled path, as at startup: a
  pending file `not_applied`, a replacing one `uncertain` with `consistentWith` from the observe port. A pending release is
  completed from its intent.
- **A stuck operation** (one whose observation fails or that stays `uncertain`) does not block removal. Settlement always
  ends the operation `reconciled`; an `uncertain` file is a terminal state and the removal accepts it. The file's bytes are
  the user's working tree, which `remove` deletes anyway; the backup is erased like any other.

### 4.2 Where the removal's approval is spent

`remove` keeps the gate's own spend (`execute`): the approval is spent before the handler runs, and its `authorised` row
is written then, outside any transaction, before `REMOVING` is journalled. So a crash at any later point (after the
commit of `REMOVING`, during git's removal or the erase, before the completion row) still leaves the `authorised` row
and the `REMOVING` transition in the audit: a reader sees that the consent was consumed. Every refusal that can be known
before the spend is made by `remove`'s content hook, under the same project mutex, before the gate spends: an unknown
workspace, the wrong state, a run, and a discard or restore still running (`operation_busy`); each costs the user
nothing. The one refusal after the spend is the second line of the count binding (`backups_changed`), which fails closed:
the approval is burned and the user confirms again. The deferred spend of `releaseBackup` (`discard-handler.md` section
7) is not needed here: no journal refusal sits between the spend and the effect that the hook cannot make first.

## 5. Idempotence, concurrency and readers

- **A second removal call** for a workspace already `REMOVING` resumes it (section 2), under its own confirmation.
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
  or interrupted removal leaves the workspace `REMOVING`, and the next `remove` or recovery resumes it where it stopped:
  a done release is skipped, a recorded intent is completed, a pruned unit is gone, and a blob already removed is a no-op.
- **Audit.**
  - An operation that **holds bytes** (the real erase) gets its `worktree.release_backup` rows, `start` and `done`, as for
    an ordinary release.
  - Operations **without bytes** get no per-operation rows; neither does pruning. The removal's own `worktree.remove` row
    gains two closed counts, `releasedCount` and `prunedCount` (the operations released and pruned by the call that
    completed the removal; 0 when there were none, never absent), and nothing else. The allowlist gains exactly those two
    keys. A removal resumed across calls records the last call's counts; the per-operation rows record every erase.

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
- **A synchronous spend in the transaction (done).** `ChallengeManager.consume` spends before its action runs, so the
  release would lose an approval the journal then refuses. DC-4f's second part split it: `ChallengeManager.prepare` makes
  every check and spends nothing; its handle's synchronous `spend()` runs inside the release's intent transaction, after
  the journal's refusals and the start row (the gate's `executeDeferred`, for `releaseBackup` only, the
  `approvalSpend: "in-handler"` flag; `discard-handler.md` section 7). A release the journal refuses spends nothing, and
  no hook is true by default. The removal keeps the gate's own spend (section 4.2): its refusals come first, in its
  content hook.
- **No always-true hook outside tests (pinned).** A source pin refuses `consume: () => true` (and any constant-true hook) in shipped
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

## 9. When a removal needs attention: the way out

Every refusal below leaves the workspace and its backups as they were: nothing is erased without the proof, so the way
out is always to make the proof true (or the store available) and run `remove` again, under a NEW confirmation and a NEW
idempotency key.

If you moved the worktree, move it back or run `git worktree prune`, then remove again.

- **`needs_attention` on a `REMOVING` workspace** (git still lists the worktree, at its recorded path, on its branch or
  with its managed id; or its path still exists; or git cannot answer). Usually the worktree was moved or deleted by hand
  after the removal stopped. In the project's repository:
  1. `git worktree list` shows where git has it.
  2. Remove it with git: `git worktree unlock <path>` (Axis locks its worktrees), then `git worktree remove --force
     <path>`; or, if the directory is already gone, `git worktree prune`.
  3. Make sure nothing is left at the recorded path.
  4. Run `remove` again: the proof now holds, git's removal is skipped, and the backups are erased.
- **`needs_attention` on a `FINALISED` workspace** whose worktree cannot be located (deleted or moved by hand before any
  removal). The proof is never used for a `FINALISED` workspace. Put the worktree back where it was (`git worktree move`
  it back), or recreate the checkout with `git worktree repair`, then run `remove` again.
- **`history_stuck`**: every backup was released but the discard history could not be pruned (an operation not settled
  yet). Restart Axis: the startup settlement settles open operations and finishes pending releases, and startup recovery
  then finishes the removal by itself when git's removal is proven done. Otherwise run `remove` again. If it persists,
  it is a defect: report it (the audit rows name the operations).
- **`discard_starting`**: the backup store is still starting (the settlement, the recovery of interrupted removals). Wait
  and try again.
- **`discard_store_unavailable`**: the backup store failed to start (the log says `discard_start_failed`), so no erase
  can run and `remove` refuses rather than leave backups behind. Restart Axis; if it persists, check that the data
  directory is the user's own and not shared, then restart again.
