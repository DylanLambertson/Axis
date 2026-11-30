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
5. **Intake** through the discard's file system: each file read ONCE through the anchored root. Those bytes must hash,
   raw and in process, to the round's object id (`unsupported_conversion` otherwise): under a clean or eol filter the
   plan holds object-form bytes, not the work tree's. No `git hash-object` runs: that would be a second read. The same
   bytes are the backup and the replace's compare-and-swap base.
6. **The secret scanner** over the backup. A finding counts and does not refuse (the backup of a secret-bearing file is
   still a tier-2 discard: section 9.2, "A **finding does not refuse.**"). A scan that cannot complete is
   `backup_refused`.
7. **The running registry** entered (left in a `finally`), the trust gate (`untrusted`), the daemon-wide backup admission
   (32 MiB in flight, `E_UNAVAILABLE`), the last cancellation point, then the core's intent.
8. **Per file:** T1 and T4 again; then `replacing`, the anchored replace and its mark. A revoke between files stops before
   the next one, and the files not begun are marked `not_applied`, never touched.
9. **The final transaction,** or the settlement of a file still `replacing`. The reply comes from the journal, each file by
   review's `fileId`.

## 2. Trust over time

- The gate's ticket is spent as the FIRST statement of the core's `beginDiscard`, before any read, quota or put. A spent,
  stale (over 1 s on the gate's clock) or foreign ticket refuses `untrusted` with nothing done, and a ticket is spent
  even when the call is then refused.
- T1 (the journal's trust record) and T4 (the registry's revoke) are read again synchronously inside the intent's
  transaction. False, a throw, or anything but `true` rolls the intent back, its blobs removed. They are read again
  before each file's `replacing` mark.
- **The accepted window** is the asynchronous T2 (the folder binding), W (the worktree's git directory) and T3 (main's
  answer), from the gate's admission to the intent's commit: the puts of at most 200 files, inside the call's 30 s. After
  a file's `replacing` mark nothing stops that file: its write completes or is settled.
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
  holds the discarded version.
- **Every blob before any file:** the backups are read and checked against the journal first. A missing or wrong one
  (`backup_missing`) touches no file, and the restore ends with its files `not_applied`.
- **The crash matrix** (six points, restarted twice): the file is exactly the discarded or the restored version, the
  restore is reconciled, the source's file is never left reserved, and each row exists once.

## 7. How DC-4f attaches

- **The release** keeps its workspace check and the tier-4 synchronous in-transaction spend.
- **Serving:** the five rows move from `plannedContracts` to the served table in one change, and the handlers are
  registered in compose with `ready()` checked on every call. ONE core, release, settlement, running registry and backup
  admission per host.
