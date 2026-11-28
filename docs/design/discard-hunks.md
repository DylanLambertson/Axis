# Discarding hunks, and undoing a discard (DC-4)

Status: contract note for ticket DC-4 (`docs/design/own-shell-plan.md`), round 3, for review before any code. NEW methods
in `axis.worktrees/1`: `discardHunks`, `restoreBackup`, `releaseBackup`, and the recovery reads `discardOperations` and
`discardOperation`.

Prerequisites:
- **DC-1a's anchored root and workspace admission** (`docs/design/files-contract.md` sections 2 and 3.8), implemented and
  reviewed. The discard and restore path adapter relies on them.
- **DC-4a, a durable swap in `@axis/broker`** (section 0), its own PR with its own review.

Decisions recorded with the master session (2026-11-28):
- tier 2 with project trust, under the conditions of section 7;
- the undo and the recovery reads are in scope, and all the methods are served only together;
- a selected cut hunk needs the REV-1 acknowledgement.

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
- On macOS, `fsync` does not flush the drive cache (`F_FULLFSYNC` is not reachable from Node for these files), so a
  power loss can undo the working-tree replacement there. The backup is unaffected (section 9). This is part of RR-103.
- The composer's writes get the same durability; that behaviour change is reviewed in DC-4a.

## 1. Why

The Changes module v1 (OS-15) offers **-** per hunk. DC-2 gave the identities (`fileId`, `versionId`, `hunkId`) and the
proven applier. Missing are a backed-up, journalled working-tree write of exactly the selected hunks, an undo, and a way to
find an interrupted operation. The whole-file `axis.worktrees/1.discard` is in the contract but not served
(`handlers/worktrees.ts`, `notServed`).

## 2. The methods

```text
discardHunks { id, head, selection: [ { fileId, versionId, hunkIds, acknowledgedHunkIds? } ] }   (write, tier 2, project)
  -> { operationId, discarded: [ { fileId, hunkIds } ], lostChange: [fileId] }
restoreBackup { id, operationId, fileIds, acceptUncertain?: true }                                 (write, tier 2, project)
  -> { operationId (the restore's), restored: [fileId], lostChange: [fileId] }
releaseBackup { id, operationId }                                                                  (write, tier 2, project)
  -> { released: true }
discardOperations { id, cursor? }                                                                  (read, tier 0)
  -> { operations: [ Summary ], nextCursor? }
discardOperation { id, operationId }                                                               (read, tier 0)
  -> { summary: Summary, files: [ { fileId, state } ] }
Summary = { operationId, kind: "discard" | "restore", state, sourceOperationId?, fileCount, counts: { <state>: n } }
```

- **Identities.** `id` is the workspace. The selection's ids are those of `axis.review/1.hunks`. A restore and a release
  name a journalled OPERATION, never a ref or a path.
- **Bounds.**
  - `selection`: 1 to 200 unique `fileId`s, each with 1 to 200 unique `hunkIds`; `acknowledgedHunkIds` is a subset; at
    most 2,000 ids.
  - `fileIds`: 1 to 200, unique.
  - `discardOperations`: at most 50 summaries a page, newest first, with an opaque cursor (the journal sequence of the last
    summary, bound to the workspace), so EVERY retained operation is reachable.
  - `discardOperation`: one operation with at most 200 files.
- **Message budget.** A summary is at most 12 values; a 50-summary page is under 700 values. A detail is under 700 values.
  Both are far inside the 10,000-value and 1 MiB walk. The maximum page and the maximum detail are pinned through the
  real dispatch and client validation. Every candidate reply and error detail is checked before any effect.
- **Callers.** User only: `userRule(2, "project")` for the writes and `userRule(0)` for the reads, and each handler also
  refuses a non-user actor (`E_NOT_FOUND`). All join `PLUGIN_DENY_METHODS` and stay outside `WEB_ALLOWED`. None has a
  composer, CLI or messaging route. No reply carries a path.
- **Idempotency.** The three writes require an idempotency key (section 10).

## 3. `discardHunks`: binding and freshness

A new review round per call, as `build`. Each check refuses the whole call before anything is written:

1. **Head and branch:** `head_moved`, `not_head`.
2. **Version:** `file_not_found`, `selection_stale`. A version mismatch and an id that is not a hunk of this round are
   both `selection_stale`.
3. **Kind:** a modified regular text file with hunks (`no_hunks` otherwise). `not_hunk_discardable` refuses:
   - a rename, an add, a delete, a mode change or a type change;
   - a symlink or a submodule;
   - an unusable path or a content filter (`unsafe_path`, `filtered_path`).
4. **Raw round trip:** `hash-object --no-filters` of the worktree file equals the round's `newOid`, else
   `unsupported_conversion` (`core.autocrlf`, `eol`, `ident`, `working-tree-encoding`). The CAS stays on raw bytes.
5. **Acknowledgement:** every selected `truncated` hunk is in `acknowledgedHunkIds`, else `truncated_hunk` (section 6).
6. **Not during a run:** `run_active`.
7. **Storage budget:** section 9's quotas, else `backup_quota`.
8. **Under the project mutex,** from the backup through the final transaction. The project trust ticket is spent inside
   the mutex.

## 4. What is written, and where

- **The complement, a new core operation.** `ReviewSession.discardPlan(path, hunkIds, { acknowledged })` returns
  `applyHunks(old, hunks, all minus S)`.
  - It is the proven applier, with the all-hunks round-trip proof, separate from `build()`: `build`'s REV-1 gate is
    unchanged, and retained cut hunks need nothing.
  - The result is proved against `git apply -R` of exactly S.
- **The path adapter: no link in any component, the exact path.**
  - Every component, walked from the workspace root with `lstat`, is a real directory, and the leaf is a regular file
    (`symlink` otherwise).
  - On Linux the walk goes through DC-1a's anchored root, one `O_NOFOLLOW | O_DIRECTORY` open per component. The leaf is
    opened `O_NOFOLLOW` relative to its parent descriptor, and its descriptor path must equal root plus the selected path,
    byte for byte; otherwise `alias`.
  - Two selected paths with one `dev:ino` refuse `alias`. A leaf with more than one link refuses `hard_link`.
  - `dev:ino` at the content check must equal it at the final swap check.
  - The workspace is admitted by DC-1a's workspace admission. The descriptors follow DC-1a section 3.8.
  - On macOS the walk is path-based (RR-103).
- **Content compare-and-swap reaching the final swap.** The leaf is read through its descriptor and must have object id
  `newOid` (`changed` otherwise). The swap runs with `base: contentDigest(those bytes)`, so `swap.ts` re-hashes at its
  last check.
- **The write** is DC-4a's durable swap, the mode kept. It is read back after.
- **Only the selected files** are opened for writing. Unselected bytes and other files are unchanged.
- **The real index is never staged into or written.** Classification reads are allowed, and the index file is byte for
  byte unchanged.

| Case | Decision |
|---|---|
| Hard link | Refused `hard_link`. |
| A symlink in any component, internal or external | Refused `symlink`. |
| Case or normalisation alias; two selections on one file | Refused `alias`. |
| Workspace root replaced or retargeted | Refused at DC-1a admission; on Linux the anchor keeps lookups on the admitted directory. |
| Extended attributes, ACLs | The mode is kept; xattrs and ACLs are not. Undo is of bytes. RR-102. |
| Network file systems | No all-or-nothing guarantee. RR-103. |

## 5. File states: what is known, and what is only consistent

A file's history is not inferred from its current bytes. Equal digests show what the bytes ARE, not who wrote them (a user
can write the same bytes). The journal records per file:

| State | Set when | Terminal |
|---|---|---|
| `pending` | journalled; no write intent yet | no |
| `replacing` | committed durably just before the rename | no |
| `written` | the rename returned in this process and the read-back matched, committed in the final transaction | yes |
| `possibly_written` | the rename was attempted and a later step failed (directory sync, parent check, read-back) | yes |
| `not_applied` | the call stopped before this file's `replacing` mark, or, after a crash, it was still `pending` (whatever its bytes) | yes |
| `uncertain` | after a crash in `replacing`, with a `consistentWith` of `after`, `before` or `neither` (the current digest), never "written by Axis" | yes |
| `restored` / `restore_uncertain` | on a discard's file, set by a restore in its own final transaction (section 10) | yes |

- A failure reply after the first `replacing` mark is `E_CONFLICT` (or the mapped code) with `details`: `operationId`,
  `written`, `possiblyWritten`, `notApplied` and `lostChange`, at most 200 each, checked before effects. The failing file
  is in `possiblyWritten` whenever its rename ran.
- **What the UI says** (OS-15) for `uncertain`: "Axis cannot tell whether it changed this file. It now holds the discarded
  version", or "its original text", or "something else". Restoring an `uncertain` file needs an explicit decision
  (`acceptUncertain: true`), bound to the bytes by the restore's CAS. `consistentWith: neither` is never overwritten.

## 6. Cut lines: the acknowledgement is required

- **Selected cut hunks.** Each selected hunk that is `truncated` in this round must be in `acknowledgedHunkIds`, otherwise
  `truncated_hunk`. The acknowledgement is bound to the `versionId` and the selection, and audited like `build`'s
  (`review.acknowledge`, by `fileId`).
- **Retained cut hunks** need nothing.
- **OS-15** must name the truncated selected hunks and say that bytes not shown will be discarded. A flag alone is never an
  acknowledgement.

## 7. Tier: 2 with project trust (decision), tier 4 rejected

**Decision: tier 2 with project trust,** under conditions that are part of the decision:

- **(a) a durable backup and journalled intent, committed together, or nothing.** The backup is in the journal (section 9),
  durable at commit (`synchronous=FULL`, and `fullfsync` on macOS), and committed in the same transaction as the intent and
  the `start` audit row, before any replacement. A secret-scanner refusal of a selected file's content is `backup_refused`,
  and a full quota is `backup_quota`; both are fail-closed, with nothing written.
- **(b) a product undo and recovery:** `restoreBackup`, `discardOperations` and `discardOperation`, served with the discard
  (section 12).

Why not tier 4. Native confirmation is for writes the product cannot undo: `finalise` and `remove`. A hunk discard is undone
byte for byte by `restoreBackup`, within section 8's limits. Raising it above the whole-file discard (tier 2 once served)
would be inconsistent, and a native dialog on every **-** trains click-through.

**Residual (RR-104).** A compromised authorised renderer can discard without a click, as it could call the whole-file discard
once served. This is bounded by the backup, the journal, the audit, the undo and the project trust gate. It is accepted
under ADR 0011's renderer model.

## 8. What "recoverable" means, exactly

Undo restores the bytes the backup holds. It cannot recover a write it never saw. The broker's outside-lock window
(`swap.ts` items 4 and 5) applies to discard AND restore, between the last check and the rename:
- an editor's atomic save in that window is lost unseen (`lostChange: false`);
- an in-place edit is lost and reported. Its `fileId` goes in `lostChange` in the reply, partial replies included, and in
  the audit's `lostChangeCount`, and OS-15 tells the user;
- a late parent swap is the same window.

All of it is RR-103. So a restore protects a newer edit made before its last check, not one made in that window.

## 9. Backup, journal, storage

- **The backup lives in the journal, not the repository.** No repository ref and no git object is relied on, so a CLI run
  deleting refs, `git gc`, or an unsynced git object or ref cannot lose it. In one journal transaction, before any
  replacement, the daemon records:
  - `discard_operations`: `operationId`, workspace, kind, state, a monotonic sequence, `sourceOperationId` for a restore;
  - `discard_operation_files`: per file, the `fileId`, the repository path (journal-private), the before and after
    digests, the state, and for a discard the before BYTES (the backup);
  - the `start` audit row.

  The journal and the audit share one database, so all of it commits atomically and durably (`synchronous=FULL`, plus
  `fullfsync` on macOS). Before the commit, the before bytes are the very bytes the content check read. After it, they are
  read back from the journal and compared, before the first write.
- **The write sequence.** Per file: commit `replacing`, swap, read back. Then ONE final transaction commits every file's
  terminal state, the operation's terminal state (`done` or `partial`), the outcome audit row and, for a restore, the
  source discard's `restored` marks. An unaudited terminal state cannot exist. If the final transaction fails after
  renames, the rows stay non-terminal for reconciliation, and the reply is `possiblyWritten`.
- **Restart reconciliation.** Only non-terminal operations are scanned, through an index on state. At most one is in
  flight per workspace (the mutex), so the work per start is bounded by the number of workspaces.
  - Each operation is settled in ONE transaction, with its `reconciled` audit row: `pending` gives `not_applied`;
    `replacing` gives `uncertain` with `consistentWith`.
  - A second restart is a no-op.
  - A restore's source marks are settled in that transaction too: `restore_uncertain` on the discard's file.
- **Storage bounds.**
  - Per operation, the selected files' before bytes total at most 16 MiB (each file is at most 1 MiB).
  - Per workspace, at most 256 MiB of backup bytes and 1,000 retained operations.
  - A call that would exceed either refuses `backup_quota` before anything is written. Nothing is pruned silently.
  - `releaseBackup` (the user's explicit choice, audited) deletes one terminal operation and its backup.
  - Removing the workspace deletes its operations in the same transaction as the removal.
- **Migration.** One forward-only journal migration after the current version (`JOURNAL_SCHEMA_VERSION`) adds:
  - both tables, with foreign keys to the workspace (cascade on removal) and from a restore to its source;
  - `CHECK` constraints on kind and states, and indexes on (workspace, sequence) and on state.

  Its tests: a populated current-version database migrated and reopened, a migration failure and reopen, the quota
  boundary, and removal followed by a restart.

## 10. `restoreBackup`, `releaseBackup`, idempotency, audit, errors

**`restoreBackup { id, operationId, fileIds, acceptUncertain? }`** writes back, per named file, the discard's backed-up
bytes.

- **Trusted operations only.** The operation must belong to THIS workspace and be a discard (`operation_not_found`). Each
  `fileId` must be one of its files (`file_not_found`).
- **The path** comes from the journal row, validated again (request path rules and `lexicalSegments`), not only by hashing
  it to the `fileId`. An unsafe path refuses `unsafe_path`.
- **By file state:**
  - `written` or `possibly_written`: restorable;
  - `uncertain`: restorable only with `acceptUncertain: true` (`uncertain_needs_decision` otherwise), and never when
    `consistentWith` is `neither`;
  - `not_applied`: nothing to restore (`not_applied`);
  - already `restored`: `already_restored`; `restore_uncertain`: needs `acceptUncertain`.
- **Content CAS to the final swap:** the current bytes must equal the discard's after digest, else `changed`.
- **The write and its accounting.** The path adapter, the durable swap and the read-back of section 4. The restore is its
  own operation, with the states of section 5, a `start` audit committed with its intent, and one final transaction with
  the source marks.
- Refused during a CLI run (`run_active`).

**`releaseBackup { id, operationId }`** deletes a TERMINAL operation of this workspace and its backup bytes, in one
transaction with its audit row. A non-terminal operation is refused (`operation_busy`), and an unknown one
(`operation_not_found`). A replay returns `released: true`.

**Idempotency** (pipeline behaviour, then the journal):
- completed and retained: the stored reply;
- in flight: refused as a duplicate;
- same key, different payload: refused;
- a call that failed, or a crash: the pipeline answers `outcome-unknown`, and `discardOperations` and `discardOperation` are
  the answer, after reconciliation;
- expired key, or a fresh key: a NEW intent. The once-only claim holds within the retention only. After a discard, a
  restore and a fresh request, the same hunks are discarded again as a new operation (the DC-2 exact-revert identity).
  This is tested.

**Audit**, NEW actions on the allow-list, with no path, no hunk id and no content:
- `worktree.discard_hunks` and `worktree.restore_backup`, with `workspaceId`, `operationId`, `fileCount`, `hunkCount`
  (discard), a `phase` (`start`, `done`, `partial` or `reconciled`) and the counts per state, including `lostChangeCount`;
- `worktree.release_backup`, with `workspaceId` and `operationId`.

**Errors.** Handler codes only, with a closed reason enum from `@axis/protocol`. Messages are fixed.

| Code | Reasons |
|---|---|
| `E_CONFLICT` | `head_moved`, `not_head`, `selection_stale`, `changed`, `not_hunk_discardable`, `unsupported_conversion`, `unsafe_path`, `filtered_path`, `symlink`, `alias`, `hard_link`, `truncated_hunk`, `run_active`, `backup_refused`, `backup_quota`, `already_restored`, `not_applied`, `uncertain_needs_decision`, `operation_busy` |
| `E_NOT_FOUND` | `file_not_found`, `operation_not_found` |
| `E_INVALID_ARGUMENT` | `no_hunks`, `bad_cursor` |
| `E_UNAVAILABLE`, `E_CANCELLED`, `E_INTERNAL` | no reason |

## 11. Tests (written first)

Real repositories through the composed daemon.

- **Exactness:**
  - a seeded property test against `git apply -R` of exactly S;
  - the cut bound (1023, 1024, 1025) with CRLF, a bare final CR and no final newline;
  - identical hunks at two places;
  - unselected bytes and other files unchanged; the index file byte for byte unchanged after success and every failure.
- **Conversions:** each fixture first shows the raw OID differs from the snapshot OID, then the call refuses
  `unsupported_conversion` (`core.autocrlf`, `eol=crlf`, `ident`, `working-tree-encoding`). A no-conversion CRLF file is
  discarded exactly.
- **The path adapter**, interleaved after the round, after the backup commit and before the swap:
  - parent links, internal and external (the review's `other/file.txt` reproduction stays unchanged);
  - leaf links and workspace-root replacement;
  - aliases on folding file systems (real platform fixtures, never passing by default on Linux);
  - two selections on one file, and a hard link added late.
- **Freshness:**
  - a same-size, mtime-restored edit, at the read and at the final swap;
  - HEAD moved, a forged id, a trust revocation while waiting for the mutex;
  - active-run refusal.
- **Cut lines:** a selected cut hunk without the acknowledgement refuses; with it, the discard and the restore are exact; a
  retained cut hunk needs nothing.
- **Durability (DC-4a):** the exact call trace, each sync omitted or misordered, the pre-rename and post-rename failures.
- **Backup and journal:**
  - the backup bytes read back from the journal;
  - a scanner refusal (`backup_refused`) and the quota boundary (`backup_quota`), each with nothing written;
  - a CLI run deleting refs and running `git gc` does not affect a restore;
  - the migration tests of section 9.
- **States and crashes:** kill the daemon before the intent commit, after it, after each `replacing` mark, after each
  rename, during the final transaction, and during reconciliation. Each time check that:
  - the states and audits are those of section 5 and 9;
  - a second restart is a no-op;
  - EXACT user edits to the before and to the after digests are classified `uncertain`, never `written` or untouched;
  - a `pending` file whose bytes equal the after digest is `not_applied`;
  - undo is reachable through the lookup, and `acceptUncertain` is required where section 10 says.
- **Restore:**
  - another workspace's operation, a foreign fileId and an unsafe journal path are refused;
  - a restore after an edit refuses `changed`; a second restore `already_restored`;
  - a crash in the restore's final transaction leaves the source marks consistent;
  - content ABA before another restore;
  - restore's own start audit failing writes nothing.
- **Recovery reads:**
  - a lost-reply operation older than the first page is reached through the cursor;
  - a 200-file operation's detail;
  - the maximum page and detail through the real client validation;
  - a forged or foreign cursor refuses `bad_cursor`.
- **Idempotency:** retained replay, in flight, changed payload, a failed partial call retried as `outcome-unknown` and
  answered by the lookup, an expired key after discard and restore (a new operation).
- **Callers and audit:**
  - user only, a non-user actor `E_NOT_FOUND`;
  - plugin and web denied by the REAL policy dispatch;
  - no reply holds a journal path;
  - errors and audit hold no hostile path, hunk text or request string;
  - a start audit failure writes nothing.
- **Serving:** a composition missing DC-1a's anchor or admission, the restore, either read or the release serves none of
  the methods. Injected compositions are tested too, by inspecting the registered methods.
- **Mutants to kill:**
  - stat data in place of the content digest; the CAS digest not passed to the final swap; no backup read-back;
  - internal symlink following; counting only resolved swaps;
  - digest equality taken as proof of a write; a `pending` file classified by its bytes;
  - a terminal state committed before its audit; restore consumption omitted;
  - pagination removed; the nested reply budget removed;
  - either sync omitted or misordered;
  - a foreign workspace's operation accepted; restore without its CAS or pre-write audit;
  - the complement inverted, or changed for a selected byte only;
  - the discard served without its prerequisites.

## 12. Serving order

`discardHunks` is not registered as served unless all of these are, and one composition predicate decides them together
(the DC-3c pattern):
- DC-1a's anchor and workspace admission;
- DC-4a;
- `restoreBackup`, `releaseBackup`, `discardOperations` and `discardOperation`.

The PRs, in order: DC-1a (its code, with the anchor); DC-4a; the journal, reconciliation, restore, release and reads;
`discardHunks` with the core `discardPlan`. The whole-file `discard` can later use the same journal; that is not part of
DC-4.

## 13. Residuals

Allocation (checked 2026-11-28 against main 04ad1baa, whose register holds RR-101 and RR-107, and the open branches):
- RR-102 to RR-104: this note's;
- RR-105 and RR-106: DC-1a's;
- RR-108 and RR-109: PV-N2's;
- RR-110: DC-3b's.

Each number is rechecked when the code registers it.

- **RR-102:** xattrs and ACLs are not kept; undo is of bytes.
- **RR-103:** late races and platform limits:
  - the broker's outside-lock window for discard and restore (an atomic save lost unseen, an in-place edit lost and
    reported, a late parent swap);
  - macOS's path-based component walk, and no `F_FULLFSYNC` for the working-tree swap (a power loss can undo a
    replacement; the journal and the backup are durable);
  - case-folding and network rename semantics.
- **RR-104:** a compromised authorised renderer can discard without a click; it is backed up, journalled, audited and
  undoable.
