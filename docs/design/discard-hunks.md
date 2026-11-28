# Discarding hunks, and undoing a discard (DC-4)

Status: contract note for ticket DC-4 (`docs/design/own-shell-plan.md`), round 2, for review before any code. Three NEW
methods in `axis.worktrees/1`: `discardHunks`, `restoreBackup` and the recovery read `discardOperations`. There is one
prerequisite: the broker durability change DC-4a (section 0), its own PR with its own review.

Decisions recorded with the master session (2026-11-28):
- tier 2 with project trust, under the conditions of section 7;
- `restoreBackup` is in scope, and the methods are served only together;
- a selected cut hunk needs the REV-1 acknowledgement (section 6).

## 0. Prerequisite DC-4a: a durable swap in `@axis/broker`

`swap.ts` today writes, sets the mode, closes and renames. It never syncs, and `BrokerFile` has no sync operation.
DC-4 needs a durable replace, so DC-4a adds, with its own review:

- `BrokerFile.sync()` (`fsync`), and the replace sequence:
  - write the temporary file, then `sync()` it, then close it;
  - rename it over the name;
  - open the parent directory and `fsync` it, so the rename persists.

  A sync failure before the rename refuses, and the target stays unchanged. A failure after the rename is reported as a
  possibly-written file (section 5).
- On macOS, `fsync` does not flush the drive's cache (`F_FULLFSYNC` is not reachable from Node). Durability against power
  loss there is the platform's, and is accepted under RR-103.
- An ordering test with a recording file system: it fails when either sync is left out or comes after the rename.
- The existing callers (composer writes) get the same durability. That is a behaviour change, reviewed in DC-4a.

## 1. Why

The Changes module v1 (OS-15) offers **-** per hunk. DC-2 gave the hunk identities (`fileId`, `versionId`, `hunkId`) and
the proven hunk applier. What is missing:
- a working-tree write that removes exactly the selected hunks, backed up and journalled first;
- an undo;
- a way to find an interrupted operation.

A discard backup (`refs/axis/backup/...`) is today recoverable only with the git CLI, which is not an undo for the
product. The whole-file `axis.worktrees/1.discard` exists in the contract but is not served (`handlers/worktrees.ts`,
`notServed`).

## 2. The methods

```text
discardHunks { id, head, selection: [ { fileId, versionId, hunkIds: [id, ...], acknowledgedHunkIds?: [id, ...] } ] }
  -> { operationId, backupRef, discarded: [ { fileId, hunkIds } ], lostChange: [fileId, ...] }       (write, tier 2, project)

restoreBackup { id, operationId, fileIds: [fileId, ...] }
  -> { restored: [fileId, ...], lostChange: [fileId, ...] }                                          (write, tier 2, project)

discardOperations { id }
  -> { operations: [ { operationId, kind, state, backupRef, files: [ { fileId, state } ] } ] }        (read, tier 0)
```

- **Identities.** `id` is the workspace. The `fileId`, `versionId` and `hunkId` are those of `axis.review/1.hunks`, so
  the user discards what they were shown. A restore names the OPERATION (journalled), never a ref string.
- **Bounds.**
  - `selection`: 1 to 200 items, unique by `fileId`, each with 1 to 200 unique `hunkIds`; `acknowledgedHunkIds` is a
    subset; at most 2,000 ids in all (the `build` bounds).
  - `fileIds`: 1 to 200, unique.
  - Every reply list has at most 200 items. `discardOperations` returns the 20 most recent operations of the workspace.
  - Each candidate reply and error detail is checked against its schema and the message bounds before any effect.
- **Callers.** User only: a `userRule` row (2 with project trust for the writes, 0 for the read), and each handler also
  refuses a non-user actor itself (`E_NOT_FOUND`). All three join `PLUGIN_DENY_METHODS` and stay outside `WEB_ALLOWED`.
  None has a composer, CLI or messaging route.
- **Idempotency.** Both writes require an idempotency key (section 10).

## 3. `discardHunks`: binding and freshness

Every call opens a NEW review round of the workspace, as `build` does. Each check refuses the whole call before anything
is written:

1. **Head and branch:** `head_moved`, `not_head`.
2. **Version:** each `fileId` is in this round (`file_not_found`), at the same `versionId` (`selection_stale`), and each
   id is a hunk of this round (`selection_stale`).
3. **Kind:** only a modified regular text file whose hunks `hunks` offers (`over_view_budget` excluded: `no_hunks`).
   `not_hunk_discardable` refuses:
   - a rename, an add, a delete, a mode change or a type change;
   - a symlink or a submodule;
   - an unusable path or a content filter (`unsafe_path`, `filtered_path`).
4. **Raw round trip:** the file's raw bytes (`hash-object --no-filters` of the worktree file, read in this round) must
   equal the round's `newOid`. Otherwise built-in conversions make the reviewed blob differ from what is on disk:
   `core.autocrlf`, `eol`, `ident`, `working-tree-encoding`. Such a file is refused `unsupported_conversion`, a truthful
   reason. The CAS of section 4 stays on raw bytes; normalising it would let a write replace bytes the backup did not bind.
5. **Acknowledgement:** each selected `truncated` hunk must be in `acknowledgedHunkIds` (`truncated_hunk`; section 6).
6. **Not during a run:** `run_active`, as the other worktree writes.
7. **Under the project mutex,** from the backup through the last journal mark. The project trust ticket is spent inside
   the mutex, and a revocation recorded before that refuses.

## 4. What is written, and where

- **The complement build, a new core operation.** `@axis/review` gains `ReviewSession.discardPlan(path, hunkIds,
  { acknowledged })`, which returns `applyHunks(old, hunks, all hunks minus S)`.
  - It is the core's proven applier, run on the base (HEAD) blob, with the same all-hunks round-trip proof.
  - The result is HEAD's file with only the unselected hunks applied: the worktree file with exactly S reversed, proved
    against `git apply -R` of exactly S (section 11).
  - It is separate from `build()`: `build`'s REV-1 gate is unchanged, and retained (unselected) cut hunks need no
    acknowledgement.
- **The path adapter (DC-4 specific): no link in any component, the exact path.** The broker's `resolveTarget` follows a
  final or parent symlink that stays inside the root (by design, for the composer). The discard and restore adapter does
  not use that resolution. For each selected path it requires:
  - every component, walked from the workspace root with `lstat`, is a real directory (or, for the leaf, a regular file):
    no symlink anywhere, internal ones included (`symlink`);
  - on Linux, the walk goes through the anchored root of DC-1a (descriptor-relative `/proc/self/fd/N/...`, one
    `O_NOFOLLOW | O_DIRECTORY` open per component). The leaf is opened `O_NOFOLLOW` relative to its parent descriptor, and
    the descriptor's path must equal the root's real path plus the selected path, byte for byte. On a case-folding or
    normalising file system a differently spelled alias therefore refuses (`alias`);
  - no two selected paths are the same file (equal `dev:ino` refuses `alias`);
  - the leaf has one link (`hard_link`);
  - the leaf's `dev:ino` at the content check equals its identity at the final swap check.

  The workspace root itself is admitted as in DC-1a's workspace admission: its own project's bound repository and a
  linked worktree of it.
- **Content compare-and-swap reaching the final swap.** Under the mutex the leaf is read through its descriptor, and its
  bytes must have git object id `newOid` (`changed` otherwise), so a same-size edit with its mtime put back is refused.
  The swap then runs with `base: contentDigest(those bytes)`, so `swap.ts` re-hashes through the descriptor at its last
  check before the rename. The check is not only a preliminary read.
- **The write** is DC-4a's durable swap, the mode kept. The new file is read back and must hash to the intended bytes.
- **Only the selected files** are opened for writing. The tests assert that unselected hunks and every other file are byte
  for byte unchanged.
- **The real index is never staged into or written.** Classification reads are allowed: the backup scanner's
  `ls-files --cached`, and the review's attribute reads. The index file is byte for byte the same afterwards (tested).
  `git status` may show the file differently, since a staged copy stays staged.

### 4.1 Edge cases (decided)

| Case | Decision |
|---|---|
| Hard link | Refused `hard_link`: rename-over would split the link. |
| A symlink anywhere on the path, internal or external, parent or leaf | Refused `symlink` (4, the path adapter). |
| Case or normalisation alias, or two selected paths on one file | Refused `alias`. |
| Workspace root replaced or retargeted | Refused at admission (DC-1a workspace admission). On Linux the anchored root keeps every lookup on the admitted directory. |
| Extended attributes, ACLs | The mode is kept; xattrs and ACLs are not (temporary file plus rename), and a git backup cannot hold them: undo is of bytes, not metadata. RR-102. |
| Open in an editor | The editor sees the file change on disk, as after `git checkout -- <file>`. See section 8 for an editor that saves in the last window. |
| Network file systems | No all-or-nothing guarantee: rename and sync semantics are the server's. RR-103. |

## 5. Mutation boundary and partial outcomes

A file's state is not inferred from a successful return. For each selected file the operation journal (section 9)
records:

| State | Meaning |
|---|---|
| `pending` | journalled, nothing done |
| `replacing` | marked durably just before the rename |
| `written` | renamed, read back equal |
| `possibly_written` | the rename was attempted and a later step failed (the parent check after the rename, the read-back, the directory sync): the file may hold the new bytes |
| `untouched` | the call stopped before this file |
| `unknown` | after a crash, the current bytes are neither the before nor the after digest (a newer edit, never overwritten) |

Files are replaced one at a time. On a failure after the first replacement, the reply is `E_CONFLICT` (or the mapped code)
with `details`:
- `operationId`;
- `written`, the `fileId`s in state `written`;
- `possiblyWritten`, the `fileId`s in state `possibly_written`. The failing file is in it whenever its rename ran.

Each list holds at most 200 items. The backup holds every file of the operation. A multi-file restore reports `restored`
and `possiblyRestored` the same way, and both write an outcome audit row (section 10). Broker errors map to the closed
reasons of section 10, never `E_POLICY_DENIED`.

## 6. Cut lines: the acknowledgement is required

A discard of a cut hunk removes bytes the user was not shown. The text being in the working tree does not make it the
user's own (CLI-generated text is working-tree text too). So:

- Each selected hunk that is `truncated` in this round must be named in `acknowledgedHunkIds`, otherwise `truncated_hunk`.
  The acknowledgement applies only where this round cuts, is bound to the `versionId` and the exact selection, and is
  audited as `build`'s is (`review.acknowledge`, by `fileId`).
- Unselected (retained) cut hunks need nothing.
- **OS-15 must** name the truncated hunks in the confirmation and say that bytes not shown will be discarded. A truncation
  flag alone is never taken as the acknowledgement.
- The backup is read back and equals, byte for byte, the bytes about to be replaced, before the first write (section 9).

## 7. Tier: 2 with project trust (decision), tier 4 rejected

**Decision: tier 2 with project trust,** under conditions that are part of the decision:

- **(a) a complete, verified, durable backup and a journalled operation, or nothing.** The backup is read back, journalled,
  and durable before the first replacement (sections 0 and 9). A selected file is at most `maxHunkFileBytes` (1 MiB), but
  the secret scanner (REF-1) may refuse a backup. That refusal is fail-closed: `backup_refused`, nothing written.
- **(b) a product undo and recovery:** `restoreBackup` and `discardOperations` ship in DC-4, and `discardHunks` is not
  served without them (section 12).

Why not tier 4. Native confirmation (tier 4 and above) is for writes the product cannot undo: `finalise` and `remove`
lose a worktree or a branch. A hunk discard is undone byte for byte by `restoreBackup`, within the limits of section 8.
Raising it above the whole-file discard (tier 2 in the contract, once it is served) would be inconsistent. And a native
dialog on every **-** would train click-through.

**Residual (RR-104).** A compromised but authorised renderer can discard hunks without a user click, as it could call the
whole-file discard once served. This is bounded by the verified backup, the journalled operation, the audit, the undo and
the project trust gate. It is accepted under ADR 0011's renderer model and is not protection against that renderer.

## 8. What "recoverable" means, exactly

Undo restores the bytes the backup holds. It cannot recover a write it never saw. The broker's outside-lock window
(`swap.ts` items 4 and 5) applies between the last check and the rename:

- **An editor's atomic save** in that window is overwritten, and is NOT seen (`lostChange: false`). Its content was never
  in the backup. This is an accepted residual (RR-103), and the window is one `lstat` long.
- **An in-place edit** in that window is seen (`lostChange: true`) but not recoverable either. The file's id goes into the
  reply's `lostChange`, the outcome audit counts it (`lostChangeCount`), and OS-15 must tell the user that an edit made
  during the discard was lost.
- **A late parent swap** (`swap.ts` item 5) is part of the same residual. On Linux the anchored walk narrows it to the
  final rename.

## 9. The backup and the operation journal

The order before the first replacement, all under the mutex:

1. **Backup commit** of the workspace worktree by the worktrees manager's `writeBackup` (`writeSnapshotRef`). Its
   objects are written durably: git `core.fsync=committed` where git is 2.36 or newer, `core.fsyncObjectFiles=true`
   before that. The ref is `refs/axis/backup/<id>/<ts>-<random>`. On git older than 2.36 the ref file itself is not
   fsynced: power-loss residual, RR-103.
2. **Read-back:** for every selected file, the blob in the backup commit (read by its commit OID) equals byte for byte the
   bytes the content check just read. Otherwise the call refuses, with nothing written.
3. **The journal operation** (NEW tables, one transaction, durable at the journal's commit):
   - `discard_operations`: `operationId`, workspace, kind (`discard` or `restore`), `backupRef`, the backup's commit OID,
     state;
   - `discard_operation_files`: per file, the `fileId`, the repository path (journal-private, never on the wire), the
     before and after content digests, and the state (`pending`).
4. **The `start` audit row.** If it cannot be written, the call refuses with nothing written.
5. **Per file:** mark `replacing`, swap, read back, mark `written` (or `possibly_written`). Then the operation is marked
   `done` or `partial`, and the outcome audit row is written.

**Restart reconciliation.** At daemon start, for every operation not `done`, the daemon reads each file whose state is not
terminal and compares its current digest:
- the after digest gives `written`;
- the before digest gives `untouched`;
- anything else gives `unknown`, and the file is never overwritten.

The operation becomes `partial` or `done`, and a reconciliation audit row is written. Nothing is replayed or rolled back
automatically.

**Recovery lookup.** `discardOperations { id }` lists the workspace's recent operations with their `backupRef` and
per-file states. So OS-15 can offer "undo" for an operation whose reply never arrived.

Operations and backups are kept until the workspace is removed (`remove` already deletes `refs/axis/backup/<id>/`).

## 10. `restoreBackup`, idempotency, audit, errors

**`restoreBackup { id, operationId, fileIds }`** writes back, for each named file, the bytes its discard's backup holds.

- **Trusted operations only.**
  - The operation must belong to THIS workspace and be a discard (`operation_not_found`).
  - Its ref must still resolve to the recorded commit OID (`backup_moved`). The ref is a symbolic ref or missing: refused.
  - The blob is read by the RECORDED commit OID (`<commit>:<path>`), never through the ref name.
  - A forged ref outside `refs/axis/backup/<id>/`, or another workspace's operation, is never consulted.
- **Paths from the journal, validated again.** The path comes from the operation's journalled row, not the request, and is
  checked against the request path rules and `lexicalSegments` on its own, not only by hashing it to the `fileId`. A
  backup tree path that traverses or is unsafe refuses `unsafe_path`.
- **Content compare-and-swap reaching the final swap.** The file's current bytes must equal the after digest the discard
  wrote (`changed` otherwise), so a newer edit is never lost. The bytes replaced are the discard's reproducible output,
  and no second backup is needed.
- **The path adapter, durable write and read-back** of section 4. The restore is its own journalled operation (kind
  `restore`, the same per-file states) with a `start` and an outcome audit row.
- **Once per discard.** Each restored file is marked `restored` in the discard's row; a second restore of it answers
  `already_restored`. Refused during a CLI run (`run_active`).

**Idempotency.** Both writes require a key. The daemon's pipeline gives:
- **completed, key retained:** a retry with the same payload returns the stored reply. The same `operationId` and
  `backupRef`, nothing written again;
- **in flight:** a retry while the first is running is refused by the pipeline as a duplicate in flight;
- **after a crash:** the key's outcome is unknown to the pipeline. The operation journal is the answer: `discardOperations`
  shows the state, and reconciliation has settled it;
- **same key, different payload:** refused by the pipeline;
- **expired key, or a fresh key:** a NEW intent. The once-only claim holds only within the key's retention. An exact
  revert has the same `versionId` and hunk ids (DC-2), so after a discard, a restore and a fresh request, the same hunks
  are discarded again. That is a new user action, not a replay, and it gets a new backup and operation.

**Audit**, NEW actions on the payload allow-list. No path, no hunk id, no content, and no request string as a
`backupRef` (only the journalled one):
- `worktree.discard_hunks`: `workspaceId`, `operationId`, `fileCount`, `hunkCount`, `backupRef`, `phase` (`start`,
  `done`, `partial` or `reconciled`), `writtenCount`, `possiblyWrittenCount`, `lostChangeCount`;
- `worktree.restore_backup`: the same fields for a restore.

**Errors.** Handler codes only, with one closed reason enum exported from `@axis/protocol`. A handler cannot raise
`E_POLICY_DENIED`. Messages are fixed and never hold a path.

| Code | Reasons |
|---|---|
| `E_CONFLICT` | `head_moved`, `not_head`, `selection_stale`, `changed`, `not_hunk_discardable`, `unsupported_conversion`, `unsafe_path`, `filtered_path`, `symlink`, `alias`, `hard_link`, `truncated_hunk`, `run_active`, `backup_moved`, `backup_refused`, `already_restored` |
| `E_NOT_FOUND` | `file_not_found`, `operation_not_found` |
| `E_INVALID_ARGUMENT` | `no_hunks` |
| `E_UNAVAILABLE`, `E_CANCELLED`, `E_INTERNAL` | no reason |

## 11. Tests (written first)

Real repositories through the composed daemon, as the client sees them.

- **Exactness:**
  - a seeded property test: the written file equals the worktree file with exactly S reversed by `git apply -R`;
  - the cut bound (1023, 1024 and 1025 code points) with CRLF, a bare final CR and no final newline;
  - identical hunks at two places;
  - unselected bytes and other files unchanged; the real index file byte for byte unchanged.
- **Conversions:** `core.autocrlf=true`, a tracked `eol=crlf` attribute, `ident` and `working-tree-encoding` each refuse
  `unsupported_conversion`; a plain CRLF file with no conversion is discarded exactly.
- **The path adapter, interleaved** after the round, after the backup read-back, and just before the swap:
  - a parent replaced by an internal or external link (the reproduction: a parent swapped for a link to `other/` whose
    file has identical bytes must refuse, and `other/file.txt` stays byte for byte unchanged);
  - a leaf link;
  - the workspace root replaced;
  - a case or NFC/NFD alias on a folding file system;
  - two selected paths on one file;
  - a hard link added before the final check.
- **Freshness:** a same-size edit with the mtime restored refuses `changed`, at the preliminary read and at the final swap
  check. A moved HEAD and a forged id are refused, and so is a trust revocation recorded while the call waits for the
  mutex.
- **Cut lines:** a selected cut hunk without the acknowledgement refuses `truncated_hunk`; with it, the discard is exact
  and restore gives back the exact bytes; a retained cut hunk needs nothing.
- **Partial outcomes:** a failure before the rename, after the rename (parent check, read-back, directory sync) and in the
  ledger or audit write. Each reply lists exactly the `written` and `possiblyWritten` files, and the journal agrees.
- **Crash and reconciliation:** kill the daemon after the ref creation, the journal operation, the start audit, each mark,
  each rename, and before the reply. On restart, reconciliation gives the terminal per-file states, a newer edit is
  `unknown` and untouched, `discardOperations` shows the operation, and `restoreBackup` undoes it.
- **Restore provenance:**
  - another workspace's operation;
  - a forged ref outside the namespace;
  - a recorded ref moved, or made symbolic, during the lookup;
  - a traversal or unsafe path in the backup tree;
  - blobs read by the recorded OID, even after the ref moves;
  - a restore after a user edit refuses `changed`, and a second restore refuses `already_restored`.
- **Durability (DC-4a):** the ordering test with a recording file system, and a sync failure before the rename.
- **Backup:** the read-back compared with the bytes replaced; a scanner refusal is `backup_refused` with nothing written.
- **Idempotency:** a replayed key returns the stored reply and writes nothing; the in-flight and changed-payload cases.
  Discard, restore, then an expired-key retry is a new operation with a new backup.
- **Callers and audit:**
  - user only; a non-user actor gets `E_NOT_FOUND`;
  - plugin and web callers are denied by the REAL policy dispatch;
  - error and audit payloads hold no hostile path, hunk text or request `backupRef`;
  - an audit failure at `start` writes nothing.
- **Mutants to kill:**
  - stat data in place of the content digest;
  - the CAS digest not passed to the final swap;
  - no read-back of the backup;
  - internal symlink following;
  - counting only resolved swaps as written;
  - omitting the durable intent or the reconciliation;
  - omitting either sync;
  - reading restore blobs through a moved ref;
  - accepting a foreign workspace's operation;
  - dropping restore's pre-write audit;
  - restore without its compare-and-swap;
  - the complement inverted;
  - a complement mutation that keeps the unselected bytes but changes a selected one;
  - the discard served while the restore or the recovery read is not.

## 12. Serving order

`discardHunks` is not registered as served until `restoreBackup` and `discardOperations` are. One composition predicate
decides all three, and a test pins that a host serving `discardHunks` serves both others. The pattern is DC-3c's. The
PRs, in order:
1. DC-4a: the durable swap;
2. the operation journal, reconciliation, `restoreBackup` and `discardOperations`;
3. `discardHunks` and its core `discardPlan`.

The whole-file `discard` can be served later under the same rule and on the same journal; that is not part of DC-4.

## 13. Residuals

The register on main ends at RR-99 plus RR-101 (OS-3.2a, merged); RR-100 is DC-2's next-free number, reserved by the
DC-1a note. RR-102 to RR-104 are free on main and on the open branches (checked 2026-11-28); RR-105 and RR-106 are reserved
by the DC-1a note.

- **RR-102:** xattrs and ACLs are not kept by a discard or a restore; undo is of bytes (section 4.1).
- **RR-103:** late races and platform limits:
  - the broker's outside-lock window: an atomic save lost unseen, an in-place edit lost and reported, a late parent swap
    (section 8);
  - on macOS, the path-based component walk;
  - case-folding and network rename semantics;
  - power loss on macOS (no `F_FULLFSYNC`) and with git older than 2.36 (ref not fsynced).
- **RR-104:** a compromised authorised renderer can discard without a click; it is backed up, journalled, audited and
  undoable (section 7).
