# The discard handler and the recovery reads (DC-4e)

Status: accepted design note for DC-4e's handlers (`packages/daemon-host/src/discard/discard-handler.ts`, `reads.ts`,
`running.ts`), under `docs/design/discard-hunks.md` sections 2 to 7 and 10. Decided with the master session on
2026-11-30. Not served: the methods stay in `plannedContracts` until DC-4f serves the five together.

## 1. `discardHunks`, in order

Each step refuses the whole call before anything is written, until the intent:
1. **The caller and the request.** A non-user caller gets a bare `E_NOT_FOUND`, thrown directly (never through `toWire`).
   The request is parsed with its schema first, because the selection resolver relies on that (it would take an empty
   selection, a file or hunk twice, or an acknowledgement of a hunk not selected). The workspace must be READY.
2. **The project mutex,** from here to the end, so a discard that finished meanwhile is what this call sees. Inside it,
   live settlement first: an ended call's operation is settled; a running one answers `operation_busy`.
3. **A fresh review round** through `resolveSelection` (the resolver `build` uses), each file's plan from that SAME round
   (`discardPlan`), and the reply's shape checked against its schema with every file as discarded.
4. **No run** of the workspace (`run_active`).
5. **The sizes, then intake** through the discard's file system. One lookup per file gives its size; the sum is checked
   against the 16 MiB of one operation (`backup_quota`) and the daemon-wide backup admission (32 MiB in flight,
   `E_UNAVAILABLE`) BEFORE any byte is read, so a refused call never holds the bytes. Then each file is read ONCE through
   the anchored root (a size changed since the lookup is `changed`). Those bytes must hash, raw and in process, to the
   round's object id (`unsupported_conversion` otherwise): under a clean or eol filter the plan holds object-form bytes,
   not the work tree's. No `git hash-object` runs: that would be a second read. The same bytes are the backup and the
   replace's compare-and-swap base. A refusal of the workspace call itself is `workspace_not_ready` (not admitted),
   `E_BACKPRESSURE` (bare, "Too many file calls are running on this project. Try again shortly.": the host's ONE files
   call limit, shared with `axis.files/1`, is full) or `E_UNAVAILABLE` (another platform), never a defect. The slot is
   the call's first step, so a busy refusal has done nothing: no gate admission, no row, and the idempotency key is freed
   (the same key runs once a slot frees). A discard or a restore holds ONE slot for its whole call; `releaseBackup` and
   the removal take none, so nothing after a tier-4 spend waits on the limit (pinned).
6. **The secret scanner** over the backup. A finding counts and does not refuse (the backup of a secret-bearing file is
   still a tier-2 discard: section 9.2, "A **finding does not refuse.**"). A scan that cannot complete is
   `backup_refused`.
7. **The running registry** entered (left in a `finally`), the trust gate (`untrusted`), the last cancellation point in
   the handler, then the core's intent: the ticket spent first, T1 and T4 read before any put, the quotas, one more
   cancellation point after the store's usage read, the puts, and one transaction with T1 and T4 read again inside it.
   The admission is given back when the intent returns, on every exit.
8. **The intent committed:** the handler says `effectPossible()` at once, so from here any failure keeps the request's
   idempotency key as outcome-unknown (the retry is refused, never run again; section 10.4).
9. **Per file:** a cancel or T1/T4 is checked; then `replacing`, the anchored replace and its mark. A cancel or a revoke
   stops before the next file's mark: the files not begun are marked `not_applied`, never touched, and a call that wrote
   nothing answers `E_CANCELLED` or `untrusted`. A file already marked `replacing` completes or is settled.
10. **The end,** still under the mutex: the call sweeps its own operation's directories for its own leftovers (a
    temporary file a write could not remove), with no grace, and records the count (`sweptCount`) or that it could not
    run (`sweepFailed`) on the closing row. Then the final transaction, or the settlement of a file still `replacing`,
    by observation with a deadline per file (5 s) and per operation (30 s), the rows the user's. The reply is built from
    the call's own record of each write, which the journal's marks match file for file.

## 2. Trust over time

- The gate's ticket is spent as the FIRST statement of the core's `beginDiscard`, before any read, quota or put. A spent,
  stale (over 1 s on the gate's clock) or foreign ticket refuses `untrusted` with nothing done, and a ticket is spent
  even when the call is then refused.
- T1 (the journal's trust record) and T4 (the registry's revoke) are read again synchronously inside the intent's
  transaction. False, a throw, or anything but `true` rolls the intent back, its blobs removed. They are read again
  before each file's `replacing` mark.
- **The accepted window** is the asynchronous T2 (the folder binding), W (the worktree's git directory) and T3 (main's
  answer): checked once by the gate and never again, so the window runs from the gate's admission to the LAST write of
  the call, not to the commit. T1 and T4 are re-read before each file; T2, W and T3 are not.
- **No time bound on the work itself:** the pipeline's 30 s answers the client `E_TIMEOUT` and aborts the signal, but
  the handler's work ends at its next check (before the first put, after the usage read, before each file); a file
  already being replaced completes. So the 30 s bounds the answer, not every write.
- **Idempotency:** a replay of the same request returns the stored reply from the pipeline (step 3 of
  `packages/daemon/src/pipeline.ts`) and never reaches the handler, so it never asks the gate or spends a ticket.

## 3. Errors

- Every core error and every closed handler refusal goes through `toWire("discardHunks")` or the read's method.
- **Outside `toWire`:** the non-user `E_NOT_FOUND`, an invalid request (`E_INVALID_ARGUMENT`), and `E_CANCELLED`. The
  approval and policy errors are the pipeline's; a handler never raises them. The gate's internal
  `E_POLICY_DENIED untrusted` becomes the closed `untrusted` first.

## 4. The reasons the user sees

| Reason | When | What the UI says |
|---|---|---|
| `not_owned` | the file belongs to another user, or a rename would change its group | "This file belongs to another user or group, so Axis will not replace it." |
| `not_writable` | the daemon cannot write the file's folder | "Axis cannot write to this file's folder." |
| `untrusted` | the project is not trusted for this window now | "This project is not trusted here. Trust it, then try again." |
| `backup_quota` | the file, the selection or the workspace's kept undo history is over its limit (section 9.3: "at most 16 MiB of before bytes (each file at most 1 MiB ...)", "at most 256 MiB stored and 1,000 retained operations") | "Too large for undo storage. Release older undo copies, or discard less at once." |
| `unsupported_conversion` | a content filter or line-ending conversion is set for the file | "Axis cannot discard hunks of a file git converts on checkout." |
| `symlink`, `alias`, `hard_link`, `unsafe_path` | a link, a second name or an unusable path | "Axis cannot safely rewrite this file." |

## 5. Decisions and residuals

- **Protected paths.** Only the git directory and lexically unusable paths are refused by the file system. Every other
  path (`.github/`, `package.json`, a nested `.gitmodules`) is review's policy: the discard rewrites only files review
  lists as modified, and only with the user's own committed text.
- **A file left `replacing`** (refused before its rename, or a crash) is settled by observation: the original bytes give
  `uncertain` consistent with `before`, the plan's give `uncertain` consistent with `after`. The call cannot prove that
  nothing was written, only what is there now.
- **`unsupported_conversion` for an outside edit.** A program that edits the file between the round and intake (inside the
  mutex, milliseconds apart) also fails the raw round trip, and answers `unsupported_conversion` rather than `changed`. A
  retry answers truly.
- **The 2,000-id cap** counts `hunkIds` plus `acknowledgedHunkIds`, and an acknowledged hunk is also selected, so it
  counts twice. OS-15's UI caps hunks plus acknowledgements at 2,000.
- **The reads** answer any workspace the journal knows (a finalised or removing one's history stays readable); an unknown
  one is `workspace_not_ready`, and another workspace's operation is `operation_not_found`, so no id is probed.

## 6. The restore (DC-4f, `discard/restore-handler.ts`)

`restoreBackup` follows the discard's order and shares its pieces (`handler-common.ts`): the bare non-user answer, the
project mutex from live settlement on, the four file-system functions, the registry, the gate, the last cancellation
point, the ticket spent as `beginRestore`'s first statement and T1/T4 inside its transaction and before each file.
- **The source:** a discard of THIS workspace (`operation_not_found`). Each review `fileId` is matched to the source's row
  by `fileIdOf` of its stored path (`file_not_found`); the core and the journal see only their own ids.
- **States first, where the byte check would hide them:** a file already restored (`already_restored`), never applied
  (`not_applied`), or uncertain without `acceptUncertain` (`uncertain_needs_decision`) answers why before its bytes are
  compared. The intent re-checks these and the rest (a released backup, a reserved file, one last observed as `neither`)
  in its transaction with the same answers.
- **The compare-and-swap:** the file's bytes, read once, must be the discard's after digest (section 10.2), else
  `changed`; those bytes are the replace's base. With `acceptUncertain`, an uncertain file is restored only when it
  holds the discarded version: the flag widens the STATES a restore accepts, never the bytes, so a user's edit after
  the discard is never overwritten. A file now over the per-file bound answers `changed` too (the discard's own write
  was within it).
- **What it holds, bounded before any read:** the files it reads and the backups it will read and hold while it writes
  (their journal sizes), each within the operation's 16 MiB (`backup_quota`), both admitted against the daemon-wide
  admission (`E_UNAVAILABLE`), which the restore keeps to the end of the call. So one restore can take the whole 32 MiB
  admission (16 MiB of files and 16 MiB of backups), and a discard at most 16 MiB of it: no call holds more than twice
  the per-operation bound. The reply's shape is checked before any effect, as the discard's is.
- **A file that already holds its original text** (a discard's `uncertain` consistent with `before`, or a
  `restore_uncertain` consistent with `after`, where the restore landed) can never become `restored`: its bytes are not
  the discarded version, so every retry answers `changed`. That is spec-conformant and safe. OS-15 must read
  `consistentWith` and tell the user "this file already holds its original text", and must not offer a restore that
  can only say `changed`.
- **The audit rows** are the discard's keys for a restore operation: `operationId`, `workspaceId`, `phase`, `fileCount`,
  `hunkCount`, `lostChangeCount`, the closing counts (`written`, ...) and the sweep's; no `secretFindingCount`. A
  restore's `hunkCount` is its file count (the core's convention since DC-4c: a restore puts back whole files).
- **Every blob before any file:** the backups are read and checked against the journal first. A missing or wrong one
  (`backup_missing`) touches no file, and the restore ends with its files `not_applied`.
- **The crash matrix** (six points, restarted twice): the file is exactly the discarded or the restored version, the
  restore is reconciled, the source's file is never left reserved, and each row exists once.

## 7. The release (DC-4f, `discard/release-handler.ts`) and its deferred spend

`releaseBackup` is tier 4 with `approvalSpend: "in-handler"` (the only method with it, pinned by a test; `specProblem`
refuses it on any other tier). The approval is spent by the handler, inside the release's intent transaction, after
every refusal the journal can make, so a release that cannot proceed costs the user nothing.
- **The handler:** the bare non-user answer; the project mutex from live settlement on (a pending release is completed
  there); the operation a discard of THIS workspace (`operation_not_found`) before anything is spent; the registry; then
  the ONE shared release, whose intent makes the journal's refusals (`operation_busy`), writes the start row, and only
  then calls the hook. The hook spends, then calls `effectPossible()`. A spend the gate refuses (the approval withdrawn,
  expired or used meanwhile) answers `E_CONFLICT`: confirm again. A backup already released is a new tier-4 decision
  that answers `released: true` with no second intent (spec 10.3).
- **The pipeline** (`daemon/src/approval.ts`): for the flagged method it calls the gate's `executeDeferred` instead of
  `execute`. The handler gets `ctx.spendApproval` (no `ctx.approved`), which marks the request spent only when called,
  so a cancel before it still withdraws the approval. A spend counts only once it RETURNED: a handler that answers
  success without a spend that returned (none, or a refused one it swallowed) is `E_INTERNAL` (`approval_not_spent`).
  A replay from another connection spends its own approval at once and returns the stored reply, as on the gate's own
  path; the handler never runs again.
- **The gate** (`gate/approvals-deferred.ts`): `execute`'s own checks before any spend, tier 4 only, then the manager's
  `prepare`. Afterwards: spent, the completion row as `execute` writes it; never spent, nothing (the challenge stays
  CONFIRMED for a retry, and expires as usual); the handle is closed either way.
- **The manager** (`challenge/src/spend.ts`): `prepare` runs exactly `consume`'s checks (and `consume` is now `prepare`,
  `spend`, the action, the completion: the state-machine table test pins the same answers and audit rows). A deferred
  `spend` re-reads the record: the same object, its generation unchanged since `prepare` (bumped on every change of
  state, token or presence), CONFIRMED, for the same caller, request and challenge digests, its token unexpired. It does
  not recompute the CONTENT: neither stored digest can change between `prepare` and `spend`, so the content's own
  check rests on the method's content lock, which the pipeline holds across `prepare`, the handler and the spend.
- **The audit, atomically:** the challenge's audit sink writes to the journal's own database, so the `authorised` row is
  part of the release's intent transaction. A commit that fails after the spend rolls both back (nothing happened); the
  challenge stays CONSUMED (burned, the fail-safe side), and the gate writes the completion row with outcome `error`,
  which names the consumed challenge by its `ref`. A daemon killed between the spend and the commit leaves no release, no
  row, and its intact backup (a challenge never survives a restart).
- **A spend REFUSED inside the intent** (the approval withdrawn, expired or used between `prepare` and the spend): the
  manager's refusal row is written inside the intent's transaction, which then rolls back. So the gate writes a closing
  `tier4.execute` row after the action, outcome `denied`, phase `spend_refused` with the reason, outside any
  transaction, once. The closing row is best effort: with the audit sink itself down it cannot be written, and the
  refusal then shows only in the answer (the action did not happen, so nothing is lost but the row). A spend refused
  OUTSIDE a transaction (no intent began) is not rolled back, so it leaves two rows: the manager's refusal row and the
  gate's closing row.

## 8. How DC-4f attaches

- **Serving:** the five rows move from `plannedContracts` to the served table in one change, and the handlers are
  registered in compose with `ready()` checked on every call. ONE core, release, settlement, running registry and backup
  admission per host.
