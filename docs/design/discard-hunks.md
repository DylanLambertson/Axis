# Discarding hunks, and undoing a discard (DC-4)

Status: accepted contract note for ticket DC-4 (`docs/design/own-shell-plan.md`); the code gets its own security review.

NEW methods in `axis.worktrees/1`:
- `discardHunks`;
- `restoreBackup`;
- `releaseBackup` (tier 4);
- the recovery reads `discardOperations` and `discardOperation`.

Prerequisites:
- **DC-1a's anchored root and workspace admission** (`docs/design/files-contract.md` sections 2 and 3.8), implemented and
  reviewed. The discard and restore path adapter relies on them.
- **DC-4a, a durable swap in `@axis/broker`** (section 0), its own PR with its own review.

Decisions recorded with the master session (2026-11-28):
- tier 2 with project trust for the discard and the restore, under the conditions of section 7;
- tier 4 (native, request-bound confirmation) for `releaseBackup`, which destroys an undo;
- the undo and the recovery reads are in scope, and all the methods are served only together;
- a selected cut hunk needs the REV-1 acknowledgement;
- a scanner finding does not refuse (section 9.2); and, on 2026-11-29, the store is blob files and no worker (section 9).

## 0. Prerequisite DC-4a: a durable swap

`swap.ts` writes, sets the mode, closes and renames; it never syncs. DC-4a adds `BrokerFile.sync()` and makes the replace
sequence exactly:

1. write the temporary file and set its mode;
2. `sync()` the temporary file;
3. close it;
4. rename it over the name;
5. open the parent directory and `fsync` it.

- A failure at steps 1 to 3 refuses, and the target is unchanged.
- A failure at step 4 or 5 is a possibly-written file (section 5).
- The ordering test records the calls on a recording file system. It rejects:
  - a missing temp-file sync, or one after the rename;
  - a missing directory sync, or one before the rename.
- The pre-rename sync failure and the post-rename directory-sync failure are tested separately.
- On macOS, `fsync` does not flush the drive cache, so a power loss can undo the working-tree replacement there. The
  backup is unaffected (section 9). This is part of RR-103.
- The composer's writes get the same durability; that behaviour change is reviewed in DC-4a.
- **A descriptor-relative writer.** The legacy `swapContained` refuses an anchor (DC-1a section 3.2). So DC-4a also adds an
  anchored replace: the temporary file is created `O_CREAT | O_EXCL | O_NOFOLLOW` through the retained parent handle of
  DC-1a's walk, and renamed over the name through that handle, and a failure removes it through that handle. It is never
  met by switching back to an absolute path. Tests: every call of the anchored replace is a one-name lookup through a
  handle, and the legacy writer still refuses an anchor before any file system effect.

## 1. Why

The Changes module v1 (OS-15) offers **-** per hunk. DC-2 gave the identities (`fileId`, `versionId`, `hunkId`) and the
proven applier. Missing are a backed-up, journalled working-tree write of exactly the selected hunks, an undo, and a way to
find an interrupted operation. The whole-file `axis.worktrees/1.discard` is in the contract but not served.

## 2. The methods

```text
discardHunks { id, head, selection: [ { fileId, versionId, hunkIds, acknowledgedHunkIds? } ] }   (write, tier 2, project)
  -> { operationId, discarded: [ { fileId, hunkIds } ], lostChange: [fileId], secretInBackup: boolean }
restoreBackup { id, operationId, fileIds, acceptUncertain?: true }                                 (write, tier 2, project)
  -> { operationId (the restore's), restored: [fileId], lostChange: [fileId] }
releaseBackup { id, operationId, approval? }                                         (destructive, tier 4, native confirm)
  -> { released: true }
discardOperations { id, cursor? }                                                                  (read, tier 0)
  -> { operations: [ Summary ], nextCursor? }
discardOperation { id, operationId }                                                               (read, tier 0)
  -> { summary: Summary, files: [ { fileId, state, consistentWith?, observedAt? } ] }
Summary = { operationId, kind, state, sourceOperationId?, fileCount, counts, secretInBackup, release: "none" | "pending" | "done" }
```

- **Identities.** `id` is the workspace. The selection's ids are those of `axis.review/1.hunks`. A restore and a release
  name a journalled OPERATION, never a ref or a path.
- **Bounds.**
  - `selection`: 1 to 200 unique `fileId`s, each with 1 to 200 unique `hunkIds`; `acknowledgedHunkIds` is a subset; at
    most 2,000 ids.
  - `fileIds`: 1 to 200, unique.
  - `discardOperations`: at most 50 summaries a page, newest first, with an opaque cursor bound to the workspace, so every
    retained operation is reachable.
  - `discardOperation`: at most 200 files, each with at most 5 values; the whole detail is under 1,300 values.
- **Message budget.** All replies are far inside the 10,000-value and 1 MiB walk. The maximum page and the maximum detail
  are pinned through the real dispatch and client validation. Replies and error details are checked before any effect.
- **Callers.** User only. The policy rows are:
  - `userRule(2, "project")` for the discard and the restore;
  - `userRule(4)` for the release: the native confirmation, the `approval` retry reference, idempotency required, as
    `finalise` and `remove`;
  - `userRule(0)` for the reads.

  Each handler also refuses a non-user actor (`E_NOT_FOUND`). All join `PLUGIN_DENY_METHODS` and stay outside
  `WEB_ALLOWED`. None has a composer, CLI or messaging route. No reply carries a path or backup bytes.

## 3. `discardHunks`: binding and freshness

A new review round per call, as `build`. Each check refuses the whole call before anything is written:

1. **Head and branch:** `head_moved`, `not_head`.
2. **Version:** `file_not_found`, `selection_stale`.
3. **Kind:** a modified regular text file with hunks. A file the review offers only whole (an add, a delete, a type
   change, a symlink, a submodule, a binary or unreadable file) is `no_hunks`, as for `build`; one with hunks and a mode
   change or a rename is `not_hunk_discardable`; an unusable path or a content filter is `unsafe_path` or
   `filtered_path`.
4. **Raw round trip:** `hash-object --no-filters` of the worktree file equals the round's `newOid`, else
   `unsupported_conversion` (`core.autocrlf`, `eol`, `ident`, `working-tree-encoding`).
5. **Acknowledgement:** every selected `truncated` hunk is in `acknowledgedHunkIds`, else `truncated_hunk` (section 6).
6. **Not during a run:** `run_active`.
7. **Live admission** (section 10.1): no unresolved operation in the workspace, else it is settled first or `operation_busy`.
8. **Capacity:** the quotas and the daemon-wide backup admission of section 9.3, else `backup_quota` or `E_UNAVAILABLE`.
9. **Under the project mutex,** from the backup through the final transaction; the project trust ticket is spent in it.

## 4. What is written, and where

- **The complement, a new core operation.** `ReviewSession.discardPlan(path, hunkIds, { acknowledged })` returns
  `applyHunks(old, hunks, all minus S)`.
  - It is the proven applier, separate from `build()`, whose REV-1 gate is unchanged.
  - It is proved against `git apply -R` of exactly S.
- **The path adapter: no link in any component, the exact path.**
  - `lstat` on every component; on Linux a descriptor walk through DC-1a's anchored root, the leaf opened `O_NOFOLLOW`
    relative to its parent descriptor, and its descriptor path equal to root plus the selected path, byte for byte
    (`symlink` and `alias` otherwise).
  - Two selections on one `dev:ino` refuse `alias`. More than one link refuses `hard_link`.
  - `dev:ino` is rechecked at the final swap.
  - The workspace is admitted by DC-1a, and the descriptors follow DC-1a section 3.8.
  - On macOS the walk is path-based (RR-103).
- **Content compare-and-swap reaching the final swap:** the bytes must have object id `newOid` (`changed`), and the swap
  runs with `base: contentDigest(those bytes)`.
- **The write** is DC-4a's durable swap, the mode kept, then a read-back.
- **Only the selected files** are written.
- **The real index is never staged into or written.** Classification reads are allowed; the index stays byte-identical.
- **Edge cases** (the rules: `discard-file-system.md`): a discard of a file carrying extended attributes, ACLs or an
  SELinux context loses them on that file (RR-102); network file systems have no all-or-nothing guarantee (RR-103).

## 5. File states: what is known, and what is only consistent

Equal digests show what the bytes ARE, not who wrote them.

| State | Set when | Terminal |
|---|---|---|
| `pending` | journalled; no write intent yet | no |
| `replacing` | committed durably just before the rename | no |
| `written` | the rename returned in this process and the read-back matched, committed in the final transaction | yes |
| `possibly_written` | the rename was attempted and a later step failed | yes |
| `not_applied` | stopped before `replacing`, or still `pending` when settled (whatever its bytes) | yes |
| `uncertain` | `replacing` when settled; with `consistentWith` | yes |
| `reserved` | on a discard's file, while a restore of it is unresolved (section 10.1) | no |
| `restored` / `restore_uncertain` | on a discard's file, set by its restore's final or settling transaction | yes |

- **`consistentWith`** is `after`, `before` or `neither`, as the digest was when the file was settled. It is on the wire
  for `uncertain` and `restore_uncertain`, with `observedAt` (the journal sequence of that observation). It is "last
  observed", not "now". A restore re-checks the current bytes by its CAS. For a discard file, `after` is the discarded
  version and `before` the original text; for `restore_uncertain`, they mean the same two versions of the restore.
- **UI wording** (OS-15) for `uncertain`: "Axis cannot tell whether it changed this file. When last checked it held the
  discarded version", or "its original text", or "something else". `neither` is never restorable.
- **Failure reply** after the first `replacing` mark: the mapped code with its closed reason only (never ids or lists);
  the recovery reads, `discardOperations` and `discardOperation`, name the operation and its files by review's `fileId`.

## 6. Cut lines: the acknowledgement is required

- Each selected hunk that is `truncated` in this round must be in `acknowledgedHunkIds`, otherwise `truncated_hunk`. It is
  bound to the `versionId` and the selection, and audited like `build`'s.
- Retained cut hunks need nothing.
- OS-15 must name the truncated selected hunks and say that bytes not shown will be discarded.

## 7. Tiers: discard and restore at 2, release at 4

**Discard and restore: tier 2 with project trust,** under conditions that are part of the decision:

- **(a) a durable backup and journalled intent, published in order, or nothing** (section 9): the backup bytes are
  durable in the backup store before the journal intent and the `start` audit are committed, and both before any
  replacement. A scanner FAILURE, a full store or a full quota refuses, with nothing written.
- **(b) an undo the renderer cannot erase:**
  - `restoreBackup` and the recovery reads are served with the discard;
  - the only way to destroy a backup short of removing the workspace is `releaseBackup` at **tier 4**, which needs main's
    native, request-bound confirmation;
  - workspace removal is `remove`, itself tier 4 with its own native confirmation, owned by main.

Why not tier 4 for the discard. Native confirmation is for writes the product cannot undo. A discard is undone byte for
byte by `restoreBackup`, within section 8's limits, and a compromised renderer cannot remove that undo without a native
confirmation. A native dialog on every **-** would train click-through.

**Trust over time** (`discard-handler.md` section 2). The gate's ticket is spent as the intent's first statement; T1 and T4
(the trust record, the revoke registry) are read before the puts, inside the intent's transaction and before each file's
`replacing` mark, so a revoke stops the next file cleanly. The accepted window is the asynchronous T2, W and T3 only:
checked once by the gate, so it runs from the gate to the call's last write (at most 200 files).

**Residual (RR-104).** A compromised authorised renderer can discard without a click. This is bounded by the backup it
cannot erase, the journal, the audit, the undo and the project trust gate. It is accepted under ADR 0011's renderer model.

## 8. What "recoverable" means, exactly

Undo restores the bytes the backup holds. The broker's outside-lock window (`swap.ts` items 4 and 5) applies to discard
AND restore, between the last check and the rename:
- an editor's atomic save in that window is lost unseen;
- an in-place edit is lost and reported (`lostChange` in every reply, partial ones included; `lostChangeCount` in the
  audit; OS-15 tells the user);
- a late parent swap is the same window.

All of it is RR-103.

## 9. The backup store

### 9.1 A separate store, published before the journal

The backup BYTES live in blob files in `<dataDir>/discard-backups/`, never in the journal and audit database. No single
transactional store is claimed, and none was relied on: the publication order below spans the two stores.
- **The directory** is created 0700 and verified at every start (the daemon's user, mode 0700, a real directory, never a
  link); anything else refuses the store with a closed reason, and DC-4's methods answer `E_UNAVAILABLE`.
- **One file per blob,** `<operationId>.<fileId>.blob`, 0600. Both ids are journal-minted base64url, each checked against
  its exact, case-exact pattern before any path is built (no separator, `.`, `..` or NUL).
- **The journal's file id is never on the wire**, which carries review's `fileId`: derived, not stored, as the shared
  `fileIdOf` (`handlers/review-wire.ts`) of the journal's path. The DC-4e and DC-4f handlers translate (no match is
  `file_not_found`); the core and the journal never see a review id.
- **Written durably with DC-4a's primitives** (an `O_EXCL | O_NOFOLLOW` temporary file, write, `fsync`, rename, directory
  `fsync`): a refused or failed write leaves no blob and no temporary file.

1. For each selected file, its before bytes are written to their blob file, as above, read back, and their digest compared.
2. Only then, ONE journal transaction holds:
   - `discard_operations` (`operationId`, workspace, kind, state, sequence, `sourceOperationId` for a restore);
   - `discard_operation_files` (`fileId`, journal-private path, before and after digests, state);
   - the `start` audit row.

The invariant: **a journal row without its blob never exists**, because step 2 runs only after step 1 returned.
Restore still checks each blob's digest against the journal: missing or mismatched refuses `backup_missing` and writes nothing.

**Orphans** (a crash between 1 and 2) and **crash leftovers** (a temporary file left before a rename, RR-103):
- the startup sweep lists the directory in batches of 200, cancellable and resumable, and deletes only exact-pattern blob
  names with no journal row and exact-pattern temporary files: never a link, a directory or any other name. A second
  restart is a no-op;
- the quota counts the actual on-disk size of the blob files, so an orphan counts until it is swept.

### 9.2 What the store holds, and who can read it

The backup is **plaintext**: user file content, not encrypted. A secret in a discarded hunk is already on the user's disk
in the worktree; the backup adds a second, longer-lived copy in a store the user does not see. So:
- the store is readable by the same OS user only (0600);
- only the daemon's backup store module reads it, and no method returns backup bytes except as a restored file;
- plugin, web, composer, CLI and messaging callers never reach it;
- it is excluded from every daemon export, diagnostic and support bundle;
- no log line, audit row or error carries a store path, a blob, or a blob digest;
- only `releaseBackup` (tier 4) and workspace removal (`remove`, tier 4) delete it.

**The scanner** (REF-1) still runs on each backed-up file. It is not a guarantee that private content is absent; it flags
what it recognises.
- A **finding does not refuse.** It sets `secretInBackup` on the operation (the reply, the summary, and a
  `secretFindingCount` in the audit, with no content). Refusing would make the most common reason to discard, removing a
  pasted secret, impossible.
- A scanner **failure** refuses `backup_refused`.
- **"Discard without backup" is rejected.** An irreversible discard is exactly what the backup and the tier-2 decision
  exist to prevent.
- Instead, OS-15 offers "discard and delete the undo copy" for a `secretInBackup` operation: the discard, then, after it
  succeeded, `releaseBackup` with its native confirmation (explicit consent). The second copy lives until that release.
  If the release is declined, the UI says the copy still exists. If it fails after its intent was recorded, the UI says
  the copy MAY NO LONGER EXIST: the deletion may have happened, and the next settlement completes the release.

### 9.3 Responsiveness, capacity, failure

- **Off the event loop.** Every read, write, `fsync`, rename and unlink of the store is a `node:fs/promises` call, which
  Node runs on libuv's thread pool, never on the daemon's event loop. No store call touches the audit database's handle, so
  the audit path never waits on the store. There is no worker thread.
- **A bounded share of the pool** (4 threads by default, shared by all the daemon's file work): the store runs at most 2
  of its file operations at once, through its own semaphore, so a 200-file backup cannot starve the rest (tested below).
- **No timeout race.** A call waits for its store operations to settle. Cancellation is honoured before the first blob
  write. After that, the call finishes or refuses with its accounting, keeping its mutex and slot until the store settles.
- **Daemon-wide admission:** at most 32 MiB of backup bytes in flight or queued, across all workspaces. A call over it
  refuses `E_UNAVAILABLE` at once, nothing written.
- **Per operation**, at most 16 MiB of before bytes (each file at most 1 MiB, one blob file per file). **Per
  workspace**, at most 256 MiB stored and 1,000 retained operations with bytes, refused `backup_quota` before effects.
- **The store failing:** a full disk, an I/O error or a refused directory refuses with no blob and no temporary file left (`E_UNAVAILABLE`)
  as long as the journal intent was not yet committed. After it, the operation follows section 5's states. The journal and
  audit database is unaffected.
- **Tests:**
  - an interval heartbeat and an unrelated cancellation request during a maximum (16 MiB, 200-file) backup: main-thread
    lag bounded by the host's idle lag (disk-backed), no sync file call in a put, the cancellation answered; host stated;
  - the 2-operation bound, by counting concurrent calls;
  - a slow store, a full store, an I/O-failing store and a refused directory (a symlink, another owner, a wrong mode);
  - the 32 MiB admission boundary, and bounded, cancellable startup work.

  Doing the store's work synchronously, removing the bound, or removing the admission bound fails them.

### 9.4 Release, retention and erasure

- **Retention.** Until `releaseBackup` or workspace removal. Nothing with bytes is pruned.
- **Release crosses two owners, so it has a durable intent**, as workspace removal has (`REMOVING` before its external
  effect):
  1. **Intent (journal, one transaction):** the operation's `release` state becomes `pending`, and the release's `start`
     audit row is written. The tier-4 approval is consumed here. From now on the operation is unresolved (section 10.1),
     and its backup counts as gone: restore refuses `backup_released`.

     **Approval versus replay.**
     - A crash BEFORE the intent commits consumes nothing and deletes nothing. The request key's outcome is unknown to
       the pipeline, and a new release needs a new native approval (the challenge does not survive the daemon).
     - A crash AFTER the intent commits: the release is completed by settlement from the recorded intent, without any new
       approval. The same request key then answers from the pipeline (stored reply, or `outcome-unknown`).
     - A NEW release call for that operation still needs its own native approval, because the method is tier 4. It deletes
       nothing more, and answers `released: true` once settled.
  2. **Deletion (backup store):** each blob file is overwritten once in place, synced and unlinked, then the directory is
     synced. A blob already gone is a no-op, so the step repeats; a failure is a closed reason and `release` stays `pending`.
  3. **Finalisation (journal, one transaction):** `release` becomes `done` with `released: true`, the tombstone keeps the
     operation and file rows without bytes, the quotas are refunded, and the outcome audit row is written.
- **An interrupted release** (a kill, or a failed journal or audit write, between any two steps) is settled at startup and
  before any conflicting live admission, by repeating steps 2 and 3 from the recorded intent. A second settlement is a no-op.
  The user's confirmation was given at step 1, so completing the release is the truthful outcome. The recovery reads show
  `release: pending` until step 3 and never advertise an undo for it.
- **Overwrite-then-unlink is best effort, and said so.** On copy-on-write and journaling file systems, flash storage, and
  file-system snapshots, the old blocks can outlive the overwrite. RR-113 records what remains.
- **The blob invariant, qualified:** for an operation whose `release` is neither `pending` nor `done`, every journal file
  row has its blob. Once `release` is `pending`, a missing blob is expected and never reported as `backup_missing`.
- **Accounting and history bounds.**
  - Bytes leave the 256 MiB quota, and the operation leaves the 1,000 retained-with-bytes count, at step 3.
  - Separately, ALL operations of a workspace (with or without bytes: discards, restores, tombstones) are bounded at
    10,000.
  - History is pruned in units: a discard together with all its restores. A unit is prunable only when the discard is
    released (no bytes) and all its restores are terminal. The oldest prunable unit goes first, with a `history_pruned` audit row.
  - So a source referenced by a retained restore is never pruned without that restore, and nothing with bytes is ever pruned.
  - When the bound is reached and no unit is prunable, a new discard or restore refuses `backup_quota` (the UI offers to
    release backups).

## 10. Live admission, restore, release, idempotency, audit, errors

### 10.1 Live admission and settlement

The journal enforces **at most one unresolved operation per workspace**, by a partial unique index on the workspace over
non-terminal states. Under the project mutex, before admitting any discard, restore or release:
- if the workspace has an unresolved operation whose call is still running in this process, the new call refuses
  `operation_busy`;
- if its call has ended (a failed final transaction, say), the daemon settles it NOW, exactly as the startup
  reconciliation does: one transaction with its `reconciled` audit row, and `consistentWith` recorded. Then it admits the
  new call. So a restart is never needed for the next operation to see the truth.
- A restore **reserves** its source discard's files (`reserved`) in its intent transaction. They stay reserved for the
  whole restore lifetime, a failed finalisation included, until the restore is settled to `restored` or
  `restore_uncertain`. A reserved file cannot be restored again, and its source cannot be released (`operation_busy`).

### 10.2 `restoreBackup`

`restoreBackup { id, operationId, fileIds, acceptUncertain? }` writes back, per named file, the discard's backed-up bytes.
- **Trusted operations only:** a discard of THIS workspace whose `release` is neither `pending` nor `done`
  (`operation_not_found`, `backup_released`). Each
  `fileId` must be one of its files (`file_not_found`).
- **The path** comes from the journal row, validated again (request path rules and `lexicalSegments`), not only by
  hashing it to the `fileId` (`unsafe_path`).
- **By file state:**
  - `written` and `possibly_written` are restorable;
  - `uncertain` is restorable only with `acceptUncertain: true` (`uncertain_needs_decision`), and never with `neither`;
  - `not_applied` refuses `not_applied`;
  - `restored` refuses `already_restored`; `restore_uncertain` needs `acceptUncertain`;
  - `reserved` refuses `operation_busy`.
- **Content CAS to the final swap:** the current bytes must equal the discard's after digest, else `changed`.
- **The blob** is read from the backup store and checked against the before digest (`backup_missing`).
- **The write:** the path adapter, the durable swap and the read-back of section 4. It is its own operation, with a
  `start` audit committed with its intent, and one final transaction with the source marks.
- Refused during a CLI run (`run_active`).

### 10.3 `releaseBackup` (tier 4)

`releaseBackup { id, operationId, approval? }` destroys one operation's backup, after main's native confirmation, which
is bound to the request (workspace, operation, and the file count shown to the user). The first call returns the
challenge; the retry carries `approval`.
- It is refused for a non-terminal operation, or one with a reserved file or an unresolved dependent restore
  (`operation_busy`), and for an unknown operation (`operation_not_found`). A release already `pending` is settled first
  (section 9.4), and then answers `released: true`.
- A replay of a completed release returns `released: true`.
- It works as section 9.4 describes.

### 10.4 Idempotency, audit, errors

- **Idempotency** (the pipeline, then the journal):
  - completed and retained: the stored reply;
  - in flight: refused as a duplicate;
  - same key, different payload: refused;
  - a failed call, or a crash: `outcome-unknown` from the pipeline; the recovery reads answer, after live settlement or
    reconciliation;
  - an expired or fresh key: a NEW intent. The once-only claim holds within the retention only: after a discard, a restore
    and a fresh request, the same hunks are discarded again as a new operation (tested).
- **Audit:** NEW actions, with no path, no hunk id and no content:
  - `worktree.discard_hunks` and `worktree.restore_backup`: `workspaceId`, `operationId`, `fileCount`, `hunkCount`, a
    `phase` (`start`, `done`, `partial` or `reconciled`), the counts per state, `lostChangeCount`, `secretFindingCount`,
    and on a `reconciled` row `sweptCount` (crash leftovers removed);
  - `worktree.release_backup`: `workspaceId`, `operationId`, `phase` (`start` for the intent, `done` for the outcome);
  - `history_pruned` for pruned tombstones.
- **Errors:** handler codes only, with a closed reason enum from `@axis/protocol`. Messages are fixed.

| Code | Reasons |
|---|---|
| `E_CONFLICT` | `head_moved`, `not_head`, `selection_stale`, `changed`, `not_hunk_discardable`, `unsupported_conversion`, `unsafe_path`, `filtered_path`, `symlink`, `alias`, `hard_link`, `not_owned`, `not_writable`, `truncated_hunk`, `run_active`, `backup_refused`, `backup_quota`, `backup_missing`, `backup_released`, `already_restored`, `not_applied`, `uncertain_needs_decision`, `operation_busy`, `workspace_not_ready`, `untrusted` (user text for each: `discard-handler.md` section 4) |
| `E_NOT_FOUND` | `file_not_found`, `operation_not_found` |
| `E_INVALID_ARGUMENT` | `no_hunks`, `bad_cursor` |
| `E_UNAVAILABLE`, `E_CANCELLED`, `E_INTERNAL` | no reason |

The tier-4 release refusals of the challenge flow (declined, expired, replayed, altered) are the approval layer's, as for
`finalise`.

## 11. Tests (written first)

Real repositories through the composed daemon.

- **Exactness:**
  - a seeded property test against `git apply -R` of exactly S;
  - the cut bound (1023, 1024, 1025) with CRLF, a bare final CR and no final newline;
  - identical hunks at two places;
  - unselected bytes and other files unchanged; the index byte for byte unchanged after success and every failure.
- **Conversions:** each fixture first shows the raw OID differs from the snapshot OID, then the call refuses
  `unsupported_conversion`; a no-conversion CRLF file is exact.
- **The path adapter**, interleaved after the round, after the backup and before the swap:
  - parent links, internal and external (the round-1 reproduction);
  - leaf links and workspace-root replacement;
  - aliases on folding file systems (real platform fixtures);
  - two selections on one file, and a late hard link.
- **Freshness:** a same-size, mtime-restored edit at the read and at the final swap; HEAD moved; a forged id; a trust
  revocation while waiting for the mutex; an active run.
- **Cut lines:** without and with the acknowledgement, exact discard and restore; a retained cut hunk.
- **Durability (DC-4a):** the exact call trace, each sync omitted or misordered, the pre- and post-rename failures.
- **Backup store:**
  - publication order: a kill after each blob commit, after the journal commit, after each replacement, and during the
    orphan sweep. No journal row ever lacks its blob, orphans are swept, and the quota counts them until then;
  - a missing or mismatched blob refuses `backup_missing`;
  - the responsiveness, capacity and failure tests of 9.3;
  - the scanner: a finding gives `secretInBackup`, a failure gives `backup_refused`;
  - no log, audit row, error or bundle carries a store path or a blob;
  - release: the blob files gone after release (a marker no longer readable at its path, the overwrite seen on a kept
    descriptor), and the history bound;
  - an interrupted release: kills and journal or audit failures before and after the deletion and the finalisation.
    After each, read the history, retry the release, and restart TWICE. The state is truthful every time: `release:
    pending` until settled, never an undo advertised for deleted bytes, and the outcome audit written exactly once;
  - a crash-point matrix like DC-4a's (a kill after each step of a backup and of a release): no journal row lacks its blob,
    orphans and leftovers are swept, the state is truthful;
  - history pruning: a source referenced by a retained restore is not pruned alone; a full history with nothing prunable
    refuses `backup_quota`.
- **Live admission:**
  - a one-shot final-audit failure after the rename, then:
    - a fresh restore without restart (refused or settled first, never a silent second restore);
    - exact-content ABA (the user writes the after bytes);
    - concurrent restore attempts;
    - a release of a source with an unresolved dependent (`operation_busy`);
  - the partial unique index refusing a second unresolved operation;
  - dropping the live guard fails these.
- **States and crashes:** kill points before and after the intent, at each mark, each rename, the final transaction and
  reconciliation.
  - States and audits are those of section 5, and a second restart is a no-op.
  - Exact before and after edits are `uncertain`; a `pending` file is `not_applied`.
  - `consistentWith` reaches the client for before, after and neither, and an edit between settlement, the detail read and
    the restore is caught by the CAS.
- **Release (tier 4):**
  - discard, an attempted release without a native approval (refused), then a byte-exact restore;
  - missing, expired, replayed and altered approvals refused;
  - the release of a source after several terminal restores keeps them valid;
  - workspace removal deletes everything, and the daemon reopens cleanly.
  - Lowering the release tier fails these.
- **Recovery reads:** a lost-reply operation older than the first page reached through the cursor; a 200-file detail; the
  maximum page and detail through the real client validation; a forged cursor refuses `bad_cursor`.
- **Idempotency:** retained replay, in flight, changed payload, a failed partial call as `outcome-unknown`, an expired key
  after discard and restore.
- **Callers and audit:**
  - user only; a non-user actor gets `E_NOT_FOUND`;
  - plugin and web are denied by the REAL policy dispatch;
  - no path or bytes in any reply;
  - a start-audit failure writes nothing.
- **Serving:** a composition missing any prerequisite or method serves none, injected compositions included.
- **Mutants to kill:**
  - the content digest and the CAS: stat data in place of the digest; the CAS digest not passed to the final swap;
  - the backup: no read-back; the journal written before the blob; orphans not counted in the quota;
  - the path adapter and accounting: internal symlink following; counting only resolved swaps;
  - provenance: digest equality as proof of a write; a `pending` file classified by its bytes;
  - transactions: a terminal state before its audit; restore consumption or the source reservation omitted; the live
    guard dropped;
  - the reads: pagination or the nested budget removed;
  - durability: either sync omitted or misordered;
  - restore: a foreign operation accepted; restore without its CAS or pre-write audit;
  - the complement: inverted, or changed for a selected byte only;
  - release and serving: the release tier lowered; a release deleting before its journal intent, or finalising without
    settling an interrupted one; the backup store on the event loop; the discard served without its
    prerequisites.

## 12. Serving order

`discardHunks` is not registered as served unless all of these are, and one composition predicate decides them together
(the DC-3c pattern):
- DC-1a's anchor and workspace admission;
- DC-4a;
- the backup store (the verified directory and its startup sweep);
- `restoreBackup`, `releaseBackup` with its tier-4 approval, `discardOperations` and `discardOperation`.

The PRs, in order: DC-1a's code; DC-4a; the backup store, journal, live settlement, reconciliation, restore, release and
reads; `discardHunks` with the core `discardPlan`.

## 13. Residuals

Allocation, checked 2026-11-29 against main and the open branches: RR-102 to RR-104 and RR-113 are this note's; RR-105,
RR-106 and RR-115 DC-1a's; RR-108 and RR-109 PV-N2's; RR-110 DC-3b's; RR-111 OS-3p's; RR-112 OS-7's; RR-114 OS-3b's. Each
number is rechecked when the code registers it.

- **RR-102:** xattrs, ACLs and SELinux contexts are not kept; undo is of bytes.
- **RR-103:** late races and platform limits:
  - the broker's outside-lock window (an atomic save lost unseen, an in-place edit lost and reported, a late parent swap);
  - macOS's path-based walk and no `F_FULLFSYNC` for the working-tree swap;
  - case-folding and network rename semantics.
- **RR-104:** a compromised authorised renderer can discard without a click; the backup it cannot erase, the journal, the
  audit and the undo bound it.
- **RR-113:** backups are plaintext user content, secrets included when the scanner flags them or not:
  - they are kept until a tier-4 release or workspace removal, and readable by the same OS user;
  - after release, the overwrite-then-unlink is best effort: copies kept by copy-on-write or journaling file systems,
    flash wear levelling, file-system snapshots and data-directory backups remain.
