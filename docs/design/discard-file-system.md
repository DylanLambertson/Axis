# The discard's file system (DC-4e)

Status: accepted design note for DC-4e's file-system binding (`packages/daemon-host/src/bindings/discard-fs.ts` and
`discard-fs-observe.ts`), under `docs/design/discard-hunks.md` sections 4, 5, 9 and 10.1. Decided with the master
session on 2026-11-30. Linux only: the anchored root needs descriptor paths, and every call refuses elsewhere (DC-1a).

## 1. One call per workspace

Each discard, observation or sweep is one call, as an `axis.files` call is:
- a slot of the per-project limit;
- DC-1a's admission of the workspace (a READY workspace only; its worktree root held as a descriptor);
- every lookup one name through a handle;
- the identity rechecked after intake and before each write;
- settlement on every exit.

The handles are owned by the call's `Admission` through `admittedWritableFs`, the writable sibling of axis.files'
read-only `admittedFs`. axis.files never gets the writable one.

**What leaves the module is four functions:** `withWorkspace`, whose callback gets only `intake` and `replace`, then
`observe` and `sweepTemps`. The writable file system and the call's descriptors stay inside, so the handler cannot reach
them.

**The callback's two functions are bound to its call.** `replace` takes only a file object this call's `intake` returned
(frozen; a forged or copied one is refused). Every `intake` and `replace` the callback starts is tracked: once the
callback returns, new calls are refused, and `withWorkspace` waits for the running ones before the handles are settled,
so no write lands after it resolved, outside the caller's mutex.

**A settle mid-call** (carried over from DC-4a): the writable file system registers each rename as a pending lookup, and
that refuses once the call's settlement has begun. A settle starting between the broker's last check and its rename would
answer `possibly_written` for a rename that never happened: wrong only in the safe direction. Nothing settles a call
mid-way today (`Admission` has no deadline timer), so this is a note for whoever adds one.

## 2. Intake: what is refused before anything is backed up

Each selected file is read through the anchored walk. The refusals, each a closed reason:
- **`symlink`:** a link in any component of the path, or the file itself (the real segments differ from the requested ones).
- **`unsafe_path`:** the git directory, or a path the broker refuses lexically (`..`, an absolute path, a backslash).
  Other protected paths (`.github/`, `package.json`, a nested `.gitmodules`) are NOT refused: the discard rewrites only
  files review lists as modified, and only with the user's own committed text, so which files may be reviewed and
  discarded is review's policy, not this module's.
- **`hard_link`:** more than one link.
- **`alias`:** two selections on one `dev:ino`.
- **`too_large`:** a file over the per-file bound (section 9.3), refused by its size before it is read. The handler answers
  `backup_quota`, with the user text "too large for undo storage".
- **`not_writable`:** the file's directory is not writable by the daemon (`access(W_OK | X_OK)` on the directory's own
  descriptor path, `/proc/self/fd/<n>`). The descriptor path names the open directory itself, so this is no path lookup a
  rename could race. The check is advisory: the real guard is the temporary file's create in that directory, and a
  refusal there leaves the file unchanged (section 3).
- **`not_owned`:** the owner rule (below).
- **`not_found`** and **`changed`:** the file is gone, or changed while it was read.

A read-only FILE (mode 0444) in a writable directory is replaced with its mode kept, as `git checkout` does.

**Memory.** Intake reads at most a file's own size plus one byte (one byte more shows a file that grew while it was read)
and copies the bytes out at their own length, so 200 small files hold their content, never 200 times the per-file
bound.

**Sizes before bytes.** Intake looks every file up first and hands the caller the sum of their sizes (`reserve`) before
any byte is read: the caller checks its bounds there (the 16 MiB of one operation, the daemon-wide admission), so a
refused call never holds the bytes. A file whose size changed between that lookup and its read is `changed`. The object
intake returns is frozen and its `bytes` hands out a copy each time, so nothing outside can change the backup or the
compare-and-swap base through it.

**The owner rule.** A rename gives the file the temporary file's owner and group, so a file is replaced only when that
changes neither:
- the uid must be the daemon's effective uid (another user's file, root's included, is refused, never chowned);
- the gid must be the one a new file in that directory gets: the directory's gid when the directory is setgid, else the
  daemon's effective gid.

So a group-shared repository works when its directories are setgid to the shared group (the common set-up). A file whose
group is one of the daemon's supplementary groups, in a directory that is not setgid, is refused: a new file there would
get the daemon's own group. The rule is checked at intake, and again through the handles right before the rename.

## 3. The write

The replace is DC-4a's anchored durable replace (`replaceAnchored`):
- its compare-and-swap base is the digest of the bytes intake read;
- its `beforeRename` hook gets the replaced file's `fstat` through the parent handle, the parent's `fstat`, and the
  temporary file's own `fstat`. It refuses unless they show the same `dev:ino` as at intake, one link, the owner rule,
  and the temporary file's ACTUAL owner and group equal to the replaced file's (no prediction is trusted at the rename);
- then the result is read back through the anchor, with no link followed.

The outcomes:
- **`written`,** with `lostChange` when the broker saw an in-place change to the old file in the residual window;
- **`possibly_written`,** with `lostChange`, when the rename or the directory sync failed, or the read-back differs;
- **`not_placed`,** a refusal before the rename (stale, swapped, the owner rule, disk full at the temporary write or
  sync). The file is unchanged and stays `replacing` until the settle observes it. `tempLeft` says the temporary file
  could not be removed; the sweep removes it once the operation is settled.

**The residual window** (broker `swap.ts` item 4, RR-103): a writer outside the project mutex acting between the last
check and the rename. A change it makes in place to the old file is seen and reported as `lostChange`; a rename it makes
over the name is lost unseen. The project mutex covers Axis's own writers only.

**Extended attributes, ACLs and SELinux contexts are not kept (RR-102).** The rename gives the new file the directory's
default ACL and SELinux context, and drops the old file's extended attributes. Node cannot read them without native code,
and no external tool is spawned, so their presence is not detected: a discard of a file that carries them loses them on
that file. Undo restores bytes, not attributes.

## 4. Observation

`createObserve` answers the digest of what a file holds now, or null. Settlement turns null into `neither`.

It answers null for:
- a missing file, or a link anywhere in the path;
- anything not regular: a FIFO or a device is opened non-blocking and refused by its `fstat` before any read, and a
  directory likewise;
- a file over the bound (by size, never read);
- a file that changed while it was read (its size, time or identity moved, or the read was short or long);
- a workspace that is not admitted (not READY);
- any refusal or abort.

The read is through the opened descriptor only, at most the per-file bound. The signal is checked before and after it.

## 5. The sweep of crash leftovers

A process killed mid-write leaves a temporary file next to the target (`.axis-swap-` then 32 hex digits, or 16 before
DC-4a, then `.tmp`). `sweepTemps` removes them for one settled or ended operation, under the project mutex, with hard
limits:
- **Where:** only the directories of THAT operation's own journal paths, at most 200, each opened through the anchor with
  no link followed, on the root's own device AND with the root's own mount id (`mnt_id` in `/proc/self/fdinfo`), so
  neither another file system nor a bind mount of the same one is entered. A mount id that cannot be read (the root's or
a directory's) sweeps nothing there: the check fails closed. The paths are spelled through the one
  `parentDir` function intake uses.
- **How much:** at most 4,096 entries examined per directory, so a huge directory never stalls the settle.
- **What it removes:** a file only when it meets every condition:
  - its name is exactly the pattern;
  - it is a regular file with one link;
  - it is owned by the daemon;
  - it is within the per-file bound;
  - it is older than 60 seconds (a grace against a live temporary file of a writer that does not hold the mutex).
- **What it reports:** the count of files it REMOVED (`sweptCount`) and of those it matched but could not remove
  (`sweepLeft`, when any), for the closing row, or that it could not run (`sweepFailed`). No path is recorded. It checks
  its signal before each directory and each entry; a handler's sweep cut off by its deadline is aborted and awaited
  (bounded once more) before the mutex is released.
- **The retry:** what a handler's sweep could not remove, or a sweep that could not run (not one the workspace call
  itself refused), is retried at that workspace's next live settlement, under the mutex, with no grace. It is raced
  against the observation timeout: past it, aborted and awaited at most that long again, then left for the next
  settlement, so a hung file system never holds the project mutex. At most 64 workspaces and 200 paths each: an entry
  for a workspace no longer READY (finalised, removing, unknown) is dropped at its retry and when the cap is reached,
  and then the oldest entry makes room; a new entry is never refused. In this process only. A leftover whose removal fails every time and survives a restart is a documented
  residual (RR-103 class): a restart does not retry it; it stays visible as an untracked file.
- **The grace** is lowered to 0 only under the project mutex: by the discard or restore handler sweeping the operation
  it has just ended, and by live settlement's retry. The invariant that makes that safe: every writer of `.axis-swap-*`
  temporary files inside a worktree holds the project mutex while it writes: the composer's `write_file` (through
  `worktrees.mutex`, `compose.ts` and `compose-parts.ts`), the discard and the restore. So no live temporary file exists
  in those directories while the sweep runs. DC-4f must give the discard and restore handlers the SAME mutex instance
  as the composer's write lock (two instances would quietly break it; PR 4 pins it with an identity test).
- **What it may remove besides the call's own:** a leftover of an earlier crashed write in the same directory (a
  composer write killed mid-write, say) matches too, and is removed and counted like the call's own.

Not swept: leftovers outside a discard's directories (a composer write killed mid-write elsewhere), and a leftover past the first
4,096 entries of its directory. They stay visible as untracked files (RR-103). Residual: an entry is checked and then
removed by name through the directory's handle; a same-user process that puts another file at that exact name in
between has it removed instead (RR-103).

## 6. Tests

`discard-fs.test.ts`, `discard-fs-observe.test.ts`, `discard-fs-guards.test.ts` and `discard-fs-crash.test.ts` cover, on a
real linked worktree:
- every intake refusal;
- the owner rule's cases: a setgid directory, a supplementary group in a plain directory, another user, root, and an
  unreported owner;
- the compare-and-swap after intake, a swapped inode with the same bytes, and the owner rule again at the rename;
- an append in the residual window, reported as a lost change;
- ENOSPC at the temporary write and sync, and a failed temporary removal;
- the platform refusal;
- observation of links, a FIFO, a directory, an oversize file and a growing file;
- the sweep's conditions, its bound per directory and its refusal of a linked directory;
- a process killed while the temporary file is written, before the rename and after it. Each time the file is exactly the
  original or the plan, and the leftover is swept once.
