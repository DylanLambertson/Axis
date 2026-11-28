# Discarding hunks, and undoing a discard (DC-4)

Status: contract note for ticket DC-4 (`docs/design/own-shell-plan.md`), for review before any code. Two NEW methods in
`axis.worktrees/1`: `discardHunks` and `restoreBackup`. Decisions recorded with the master session (2026-11-28): tier 2 with
project trust under the two conditions of section 6; `restoreBackup` is in scope; no cut-line acknowledgement for a discard.

## 1. Why

The Changes module v1 (OS-15) offers **-** per hunk: "throw this change away". DC-2 gave the hunk identities (`fileId`,
`versionId`, `hunkId`) and the proven hunk applier. What is missing is a write of the working tree that removes exactly the
selected hunks, backed up first, and a way back. Today a discard backup (`refs/axis/backup/...`) is recoverable only with
the git CLI, which is not an undo path for the product. The whole-file `axis.worktrees/1.discard` exists in the contract but
is not served (`handlers/worktrees.ts`, `notServed`); `restoreBackup` is the undo both will use.

## 2. The methods

```text
discardHunks { id, head, selection: [ { fileId, versionId, hunkIds: [id, ...] } ] }      (write, tier 2, project trust)
  -> { backupRef, discarded: [ { fileId, hunkIds } ] }

restoreBackup { id, backupRef, fileIds: [fileId, ...] }                                    (write, tier 2, project trust)
  -> { restored: [fileId, ...] }
```

- `id` is the workspace. The `fileId`, `versionId` and `hunkId` are exactly the ones `axis.review/1.hunks` returned, so the
  user discards what they were shown.
- `selection` holds 1 to 200 items, unique by `fileId`, with 1 to 200 unique `hunkIds` each and at most 2,000 ids in all
  (the `build` bounds).
- There is no whole-file form and no acknowledgement field (section 5). `fileIds` in `restoreBackup` has 1 to 200 unique
  items.
- Both schemas are guarded and strict.
- Both methods are user only: a `userRule(2, "project")` row, and each handler refuses any other actor itself
  (`E_NOT_FOUND`). Both join `PLUGIN_DENY_METHODS`, stay outside `WEB_ALLOWED`, and have no composer, CLI or messaging route.
- Both require an idempotency key (section 9).

## 3. `discardHunks`: binding and freshness

Every call opens a NEW review round of the workspace, as `build` does. Any failure refuses the whole call before anything
is written.

1. **Head and branch:** `head_moved`, `not_head`, as `build`.
2. **Version:** each `fileId` is in this round (`file_not_found`), at the same `versionId` (`selection_stale`), and each
   id is a hunk of this round (`selection_stale`).
3. **Kind:** only a modified regular text file whose hunks `hunks` offers, `over_view_budget` excluded (`no_hunks`). These
   are refused `not_hunk_discardable`, because a partial revert of them is ambiguous or not a content edit:
   - a rename, an add or a delete;
   - a mode change or a type change;
   - a symlink, a submodule;
   - an unusable path (`unsafe_path`) or a content filter (`filtered_path`).

   Their whole-file revert is the whole-file `discard`'s job.
4. **Not during a run:** refused while a CLI run is active in the workspace (`run_active`), as the other worktree writes.
5. **Under the project mutex,** from the backup through the last write.

## 4. What is written: the complement build

No new patch code. Discarding the set S of a file's hunks writes `applyHunks(old, hunks, all hunks minus S)`: the core's
own applier, run on the base (HEAD) blob, with the same proof `hunks` already made that all hunks together rebuild the
snapshot blob exactly. The bytes are therefore HEAD's file with only the unselected hunks applied. That is the worktree
file with exactly the selected hunks reversed, which the tests prove against `git apply -R` of exactly those hunks
(section 10).

- **Content compare-and-swap.** Under the mutex, each file is opened contained (`@axis/broker` `openContained`, no
  symlink) and read through the descriptor. Its bytes must hash to the round's `newOid`: the snapshot blob, never stat
  data. Otherwise nothing more is written: `changed` (`E_CONFLICT`). So a same-size edit with its mtime put back is refused.
- **The write** is the broker's `swap.ts` sequence:
  - a temporary file in the same directory;
  - fsync, then rename over the name, the file's mode kept;
  - the descriptor checks of `swap.ts` item 3.

  The new file is then read back and must hash to the bytes intended, else `E_INTERNAL` (the backup holds the original).
  `swap.ts`'s residual window (item 4: a writer outside the lock between the last check and the rename) applies unchanged.
- **Only the selected files** are opened for writing. The tests assert that unselected hunks (their lines in the written
  file) and every other file are byte for byte unchanged.
- **The real index is never read or written.** `git status` may then show the file differently from before: a staged copy
  stays staged.

### 4.1 Edge cases (decided)

| Case | Decision |
|---|---|
| Hard link (`nlink > 1`) | Refused `hard_link`. Rename-over would break the link and leave the other name with the old bytes, which the user did not ask for. The broker's writes already refuse a file with more than one link (`openContained`, write modes). |
| Symlink, or a path through one | Refused (`not_hunk_discardable` from the round; `openContained` refuses a final link and a parent outside the root). |
| Extended attributes, ACLs | The mode is kept; xattrs and ACLs are NOT (temp file plus rename), and Node cannot read them portably to refuse. Residual **RR-101**, the same as every broker write. The OS-15 copy does not promise to keep them. |
| Open in an editor | Not this method's concern: the editor sees the file change on disk, as after `git checkout -- <file>`. |
| Case-folding or network file systems | Rename semantics (atomicity, case of the name) are the platform's. Residual **RR-102**: on a network file system the rename may not be atomic. |
| Partial failure across files | Files are written one at a time, each with its own compare-and-swap. A failure after some files stops, answers `E_CONFLICT` (or the failing code) with `details.discarded` listing the fileIds already written, and leaves the rest untouched. The backup holds all of them, and the outcome audit row says so. |

## 5. Cut lines: no acknowledgement

`build` needs the REV-1 acknowledgement because the user would COMMIT text they were not shown. A discard removes the
user's own working-tree text and puts HEAD's text back, and the backup holds every byte it removes, so nothing is lost
unseen. So `discardHunks` takes no acknowledgement. Two obligations replace it:

- **The backup is read back** and must equal, byte for byte, the bytes about to be replaced, before the first write
  (section 7).
- **OS-15 must show the discard target before the user confirms:** the hunk's lines, and the fact that a line was cut
  (the `truncated` flags of `hunks`). A cut line is never hidden from the confirmation.

Whether a REV-1-style acknowledgement should still be required for a cut hunk is left open for the reviewer.

## 6. Tier: 2 with project trust (decision), tier 4 rejected

**Decision: tier 2 with project trust,** the same as the whole-file `discard`, under two conditions that are part of the
decision:

- **(a) a complete, verified backup or nothing.** Every selected file is a regular text file of at most `maxHunkFileBytes`
  (1 MiB), so the backup can always hold it. A backup that cannot be written, does not hold a selected file, or does not
  read back equal refuses the call (`unbacked_data`, or `E_UNAVAILABLE`) with nothing written.
- **(b) a product undo path:** `restoreBackup` (section 8). It ships in DC-4, and `discardHunks` is not served without it
  (section 11).

Why not tier 4. Native confirmation (tier 4 and above) is for writes the product cannot undo: `finalise` and `remove` lose
a worktree or a branch. A hunk discard is undone byte for byte by `restoreBackup` from a verified backup that holds every
byte it changed. Raising it above the whole-file discard would also be inconsistent: discarding a whole file is the bigger
loss. A tier 4 discard would also put a native dialog in front of every **-**, which trains the user to click through it,
the opposite of what tier 4 is for.

**Residual, stated honestly (RR-103).** A compromised but authorised renderer can discard hunks without a user click, as
it can call the whole-file discard today. The bound on the harm:

- every discard is backed up (verified) and audited;
- `restoreBackup` undoes it;
- the project trust gate applies.

This is accepted under ADR 0011's renderer model and is not protection against that renderer.

## 7. The backup

- **Before any write,** one backup commit of the workspace worktree, under `refs/axis/backup/<id>/<ts>-<random>`, by the
  worktrees manager's existing `writeBackup` (`writeSnapshotRef`, the same writer `discard` uses).
- **Then the read-back:** for every selected file, the backup tree's blob at that path must equal, byte for byte, the bytes
  the compare-and-swap just read. Any difference refuses the call with nothing written.
- **The journal records the backup** (a NEW `discard_backups` row: workspace id, backup ref, its commit id, and per
  selected file the `fileId` and the content digest of the bytes the discard wrote). This is what `restoreBackup` trusts
  (section 8). A ref under `refs/axis/backup/` alone is never trusted: anything that can write refs in the repository, a
  CLI run in the workspace included, can make one.
- **Backups are kept** until the workspace is removed (`remove` already handles `refs/axis/backup/<id>/`). No pruning in
  DC-4.

## 8. `restoreBackup`: the undo

`restoreBackup { id, backupRef, fileIds }` writes back, for each named file, the bytes the backup holds.

- **Trusted backups only.** `backupRef` must name a `discard_backups` row of THIS workspace, and the ref must still resolve
  to the recorded commit id. Otherwise it is refused: `E_NOT_FOUND` `backup_not_found`, or `E_CONFLICT` `backup_moved`.
  Each `fileId` must be one that row recorded (`file_not_found`).
- **Content compare-and-swap.** Under the project mutex, the file's current bytes must hash to the digest recorded for
  what the discard wrote. If the user (or anything) changed the file since, restoring would lose that change, so it is
  refused `changed`. The bytes it replaces are therefore exactly the discard's output, reproducible from the backup and the
  hunks, and a restore needs no second backup.
- **The write** follows section 4, reading back included. The path comes from the backup tree (the entry whose path hashes
  to the `fileId`), never from the request.
- **Refusals:**
  - during a CLI run (`run_active`);
  - a hard link or a symlink at the path;
  - a path that is no longer a regular file.
- **Once only.** A restored file's row entry is marked restored, so a second `restoreBackup` of it answers
  `already_restored` and writes nothing.

## 9. Idempotency, audit, errors

- **Idempotency key required** (both write). A retry of a completed call returns the same reply from the daemon's
  idempotency record: the same `backupRef`, and no second discard or restore. Once that record is gone, a retry is a new
  call, and the content compare-and-swap refuses it, because the file no longer holds the round's version (`changed` or
  `selection_stale`), or, for a restore, because the entry is marked restored. It is never applied twice.
- **Audit:** two NEW actions, added to the payload allow-list. No path, no hunk id, no content.
  - `worktree.discard_hunks`: `workspaceId`, `fileCount`, `hunkCount`, `backupRef`, `phase` (`start` after the backup and
    before the first write, then `done` or `partial` with `writtenCount`).
  - `worktree.restore_backup`: `workspaceId`, `fileCount`, `backupRef`.

  A `start` row that cannot be written refuses with nothing written.
- **Errors:** handler codes only, with one closed reason enum exported from `@axis/protocol`. A handler cannot raise
  `E_POLICY_DENIED`. Messages are fixed and never hold a path.
  - `E_CONFLICT`: `head_moved`, `not_head`, `selection_stale`, `changed`, `not_hunk_discardable`, `unsafe_path`,
    `filtered_path`, `hard_link`, `run_active`, `backup_moved`, `already_restored`, `unbacked_data`;
  - `E_NOT_FOUND`: `file_not_found`, `backup_not_found`;
  - `E_INVALID_ARGUMENT`: `no_hunks`;
  - `E_UNAVAILABLE`, `E_CANCELLED`, `E_INTERNAL`: no reason.

## 10. Tests (written first)

Real repositories through the composed daemon, as the client sees them.

- **Exactness against an oracle:**
  - a seeded property test: random files and random hunk subsets; the written file equals the worktree file with exactly
    those hunks reversed by `git apply -R`;
  - at the cut bound (1023, 1024 and 1025 code points) with CRLF, a bare final CR, no final newline, and identical hunks at
    two places (the second one's id discards only the second);
  - unselected hunks and other files byte for byte unchanged; the index and `ls-files -s --debug` unchanged.
- **Freshness:** a same-size edit with its mtime restored refuses `changed`, and so does an edit between `hunks` and the
  call. A moved HEAD refuses `head_moved`; a forged id refuses `selection_stale`.
- **Kinds:** rename, add, delete, mode change, type change, symlink, submodule, filtered, unsafe path, binary and
  `over_view_budget` are each refused with their reason, with nothing written. A hard-linked file is refused `hard_link`.
- **Backup:** the read-back compared with the bytes replaced. A backup that cannot hold a file (a seam) refuses with
  nothing written. A ref made by hand under `refs/axis/backup/<id>/` is not restorable (`backup_not_found`), and a recorded
  ref moved to another commit refuses `backup_moved`.
- **Undo:** discard, then restore, and the file is byte for byte the original. A restore after the user edited the file
  refuses `changed`; a second restore refuses `already_restored`.
- **Partial failure:** the second file fails its swap. `details.discarded` names the first, the second is untouched, and
  the audit outcome is `partial`.
- **Idempotency:** a replayed key returns the same reply and writes nothing; a new key after completion is refused.
- **Callers:** user only; an agent actor gets `E_NOT_FOUND`; plugin and web callers are denied by the REAL policy dispatch;
  refused during a CLI run.
- **Audit:** the rows and their fields; an audit failure at `start` writes nothing.
- **Mutants to kill:**
  - stat data in place of the content digest;
  - no read-back of the backup;
  - restore trusting an unrecorded ref;
  - restore without its compare-and-swap;
  - the complement set inverted (S applied instead of removed);
  - the discard served while the restore is not.

## 11. Serving order

`discardHunks` is not registered as served until `restoreBackup` is. One composition predicate decides both, and a test
pins that a host serving `discardHunks` serves `restoreBackup`; the pattern is DC-3c's. The code may land in two PRs:
first the backup ledger and `restoreBackup`, then `discardHunks`. The whole-file `discard` can be served later under the
same rule, recording its backups in the same ledger; that is not part of DC-4.

## 12. Residuals

New, from RR-101 (RR-100 is the highest on main and on the open branches, checked 2026-11-28):

- **RR-101:** xattrs and ACLs are not kept by a discard or a restore (section 4.1).
- **RR-102:** rename semantics on case-folding and network file systems (section 4.1).
- **RR-103:** a compromised authorised renderer can discard without a click; it is backed up, audited and undoable
  (section 6).

`swap.ts`'s writer-outside-the-lock window applies unchanged and is already registered with the broker's writes.
