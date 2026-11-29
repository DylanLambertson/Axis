# Own shell: project actions and trust without Code OSS (OS-3b)

- **Status:** accepted contract, implemented in three parts, each with its own security review: the host side (part A, #765: `gitDirId`, `projects.describe`, the trust pre-check), main (part B, #771: the picker, the binding, the dialogs, the cooldowns) and the tier-4 cases on the real app with the §8 pins (part C). Decided under the owner's delegation: the window binding stays in main and is never signed (§3).
- **What it decides:** how the own shell adds, opens, trusts and stops trusting a project without Code OSS's workspace. Main draws its own folder picker, the renderer never sends a path, and the window's binding is main-local scoping that grants nothing.
- **Builds on, and keeps:**
  - `docs/design/project-registration-and-trust.md`: the rule, the record, the dialogs' bounds, the control messages and the trust gate. Its §8 threat rows and §9 mutants are redone here (§6, §8);
  - `daemon-host/src/main/project-actions.ts` (Electron-free, built for the Code OSS shell): reused, with a new folder source and the `open` action;
  - `docs/adr/0011-own-shell-ide-as-optional-feature.md`: "the identity schema does not change"; "the daemon never reads the window binding"; a binding change is a closed `binding_changed` event in main's log;
  - `docs/design/own-shell-main-seam.md` §5: sender first, document-bound epochs, `reply()`, the native queue, the lifetime ender.
- **Already done by OS-3.2:** the identity carries `trusted: false`; `trust.check` is "the identity's window is live in its epoch"; `axis:projectAction` answers `not_available`; every answer goes through `reply()`.

## 1. Two corrections carried over from 3.2

- **No binding is needed for a trust-dependent call.** The trust gate (`gate/project-trust-gate.ts`, `admit({ projectId, caller, workspaceId })`) takes the workspace from the REQUEST. What 3.2 lacked was a registered, trusted project, which only these actions can create.
- **The readers of a desktop identity's `workspaceId`** are more than 3.2 said. No desktop identity sets it today (`connect-broker.ts` never does), so all of these are dormant:
  - `policy/rule-table-policy.ts` `#trustOk` (a revoke of the bound workspace would deny every trust-mode call);
  - `daemon/src/pipeline.ts` (every audit row's `workspaceId`, and the idempotency scope with `memory-store.ts`);
  - `handlers/agents.ts`, and the unwired `admitNewHome`;
  - the plugin path (`gate/plugin-scope.ts`, `gate/project-trust.ts`, `rule-table-policy.ts`), where a PLUGIN identity's `workspaceId` holds a project id.

  That is why OS-3b signs nothing new (§3), and a source pin keeps them dormant for the desktop.

`own-shell-main-seam.md` §5 is corrected in the code PR.

## 2. The renderer's request

`axis:projectAction`, payload as `preload-contract.ts` parses it: `{ nonce, action }` with `action ∈ { add, trust, untrust, status }`, or `{ nonce, action: "open", projectId }`. A path never crosses the boundary.

Main checks, in order:
1. the sender (`checkAppSender`, the current document) before any parse; a bad sender gets nothing;
2. the payload;
3. one action per window at a time (else `busy`), and at most 4 windows with an action waiting (else `busy`);
4. the rates of the registration note §4.1: 6 actions a minute per window, and `status` 20 a minute;
5. **the cooldowns, per window:** after the picker's Cancel, `add` is refused `busy` for 60 s; after the Cancel or expiry of any grant dialog, that action is refused `busy` for 60 s, whatever project id it names (so cycling ids does not dodge it).

The answer is `axis:projectActionResult { nonce, outcome }`, display only, through `reply()`. The outcomes are the registration note's closed set with these changes:
- added: `opened`, `not_found`, `nested_project` and `excluded_root`;
- `no_folder` now means "no binding";
- `status_not_registered` stays (a bound project whose row was removed).

## 3. The window binding: main-local, never signed

- Main keeps, per app window, at most one binding `{ projectId }`, in memory only, in the window registry's entry. It is never persisted and never restored after a restart. There is no workspace binding in OS-3b; a workspace binding, if one is ever needed, is OS-10's, with the daemon confirming that the workspace belongs to the bound project.
- It is set only by main: by `add` (after a successful register), or by `open` with an id the daemon confirmed.
- **It grants nothing and is never signed:** `connectApp` is unchanged, and a desktop identity carries neither `workspaceId` nor a project id (a source pin and a test, with a mutant). The daemon never reads it. It scopes only main's own work: which project `trust`, `untrust` and `status` act on, and what main's dialogs show.
- **A rebind is a main-side table write and nothing else.** There is no epoch end, no `window.gone`, and no reconnect. The window's document, its sessions, its plugin views (a view pinned to its project keeps working when its host window shows another), its pending terminal opens and its in-flight calls are all untouched. A run of the previously bound project continues: runs are not bound to it.
- Main writes the closed event `window_rebound` (a count, no id, no path) to its log at each change. ADR 0011 called it `binding_changed`; it is renamed so it cannot be confused with the daemon's refusal reason `binding_changed` (§4), and the ADR is amended with this note.
- The binding is pruned at the window's close and at its lifetime end (a reload, a dead renderer). The new document starts unbound and asks `open` again.

## 4. The actions

Every daemon-supplied string goes through main's sanitiser. Paths are shown with `toDisplayPath`, which keeps the tail, so two long paths that differ only at the end never look alike. Daemon text is labelled, never shown as main's own words.

**`add`:**
1. **The picker:** `dialog.showOpenDialog(win, { properties: ["openDirectory"] })`, modal on the window. It opens ONLY for the focused window; any other window is answered `busy`. Electron 45's `OpenDialogOptions` has no abort signal (checked in the pinned typings), and main never destroys a dialog's window, so the picker cannot be closed from main. Its result is DROPPED when it returns only after a lifetime end or a binding change; then nothing is inspected or registered. A slow browse is not cut off: there is no 60 s limit on the picker.
   - The picker holds the native queue's single slot while it is open, so no tier-4 confirmation is drawn at the same time. That hold has no 60 s bound: it lasts until the user closes the picker, capped at 10 minutes. Said plainly: **while a picker is open, every native confirmation of every window waits behind it**, and each is answered `expired` at its own 60 s (its own timer, so the queue never fills behind the picker). That is a refusal, never a bypass. A picker that never returns (hung, or left behind by a destroyed window: whether Electron settles it then is observed by PR C's smoke) holds the slot until the cap; then the action answers `expired`, the slot is freed and a later pick is dropped. A window's close or lifetime end answers the action at once, but does not free the slot (main cannot tell that the picker is gone). That starvation is RR-114, mitigated by opening the picker only for the focused window, checked again when the picker is about to be drawn (it may have waited behind an approval; an unfocused window then draws nothing and answers `busy`, with no cooldown).
   - A picker Cancel is `cancelled` and starts the per-window `add` cooldown.
2. Main takes its own `realpath` of the chosen folder. That is the path it sends, and the path the dialog shows (the symlink's target, never the spelling clicked).
3. `projects.inspect { path }`. The daemon already refuses a path that is not its own realpath (`projects/binding.ts`).
4. The add dialog, through the queue: the message "Add this repository to Axis?"; the folder (shortened first, keeping its tail, then sanitised); the remote (the daemon's text, labelled, quoted with any double quote replaced, and sanitised); and main's own sentence, worded by tier: "Trusting lets runs, commits and worktree changes happen in its workspaces without asking again. Pushes and task starts still ask you to confirm each one. Only trust code you know." The buttons are Cancel (index 0, the default and the cancel answer) · Add read-only (1) · Add and trust to run (2). The button-to-`trusted` mapping is pinned by a test (index 1 sends `trusted: false`, index 2 sends `true`; an off-by-one is a mutant).
5. `projects.register { path, commonDir, gitDirId, trusted }`. **`gitDirId` is new:** `projects.inspected` returns it, and the daemon refuses `binding_changed` when either `commonDir` or `gitDirId` differs at register. A `.git` swapped between the dialog and the register (the same path, a new inode) is therefore refused, and the user is never left with a repository other than the one whose remote they saw. The journal already refuses a trust grant whose `gitDirId` differs (`records.ts`).
   - **A legitimate change of `gitDirId`** (a `git init` over the folder, a re-clone, a backup restore): the comparison is NOT relaxed. Such a project goes read-only and can never be trusted again under its row: `trust` answers `refused`, and re-adding the folder answers `opened`, binding the window to the old row. The recovery is removing the project and adding it again, which is a separate ticket (a remove action, recorded in the plan for OS-9).
6. On success: bind the window (§3) and answer `added` or `added_read_only`. If the window's lifetime ended after the register succeeded, the bind is skipped, and the answer is still the truthful `added` (or `added_read_only`), dropped by `reply()` if the document is gone.

**Outcomes of the picked folder:**

| Picked | Outcome |
|---|---|
| A subfolder of a repository (the daemon does not walk up), a linked worktree, a submodule (a `.git` file) | `not_a_repository` |
| A folder inside or around a registered project | `nested_project` |
| A folder inside or around Axis's data or worktree roots | `excluded_root` |
| An already registered folder | `opened`: the window is bound to that project, and nothing is registered |
| A symlink | its realpath is used and shown |
| A network mount | allowed when the daemon's uid and realpath checks hold, as for any folder |
| Windows | `unavailable` (projects are not registered on Windows until the SID ticket) |

**`open { projectId }`:** a new control message `projects.describe`. A malformed id is refused by `sendProject`'s strict schema in main and never reaches the host. The host answers an unknown id and a degraded journal with the existing error vocabulary (`E_NOT_FOUND`, `E_UNAVAILABLE`), never echoing the id. It is a read, and it skips the single project-message queue. Main binds the window to a confirmed id. There is no dialog, because opening grants nothing.

**`trust`** (on the window's bound project; no binding: `no_folder`):
1. `projects.describe`;
2. `projects.inspect` of the daemon-returned path, which re-derives `commonDir` and `gitDirId`; the inspected row's project id must equal the bound id, or the action is `refused` before any dialog;
3. the trust dialog: the daemon's name (labelled and quoted as the remote is), the path (`toDisplayPath` first, so the tail is kept, then sanitised), the remote line, and main's sentence; Cancel · Trust to run. The path shown is the path granted: the grant sends the described path with the `commonDir` and `gitDirId` inspected from it, and the daemon re-derives both and refuses `binding_changed` on a difference (a swap between the dialog and the grant);
4. `projects.trust { projectId, path, commonDir, gitDirId, trusted: true }`, refused `binding_changed` on a difference.

**`untrust`:** `projects.trust { projectId, path, trusted: false }`, with no dialog: it only lowers privilege. Because `open` takes any registered id, a compromised renderer can untrust EVERY registered project, and so stop their runs and end their terminals (DC-3a's revoke), not only its own window's. That widened reach is RR-114.

**`status`:** the bound project's `status_trusted`, `status_read_only` or `status_not_registered`, with `projectId` only on the first two.

**Every dialog** (the picker, add and trust) carries the window's epoch and binding from when it was asked. It is aborted by the window's lifetime end through the lifetime ender (the picker: its result dropped). A result arriving after the epoch or the binding changed is dropped: nothing is registered or trusted, and the action answers `cancelled`. The one exception is step 6 above, where the register had already succeeded.

## 5. What goes, and what stays

- The own shell never reads the Workspace Trust model: a source pin proves `trust-model.ts` is not in `main.cjs`. The Code OSS overlay keeps it, its `windowFolder` source and its project-action pins (`test/code-oss`) until OS-22. A test proves the overlay cannot select the new folder source.
- `agents/service.ts`' default `admitNewHome` is pinned as unwired, with a test.
- The daemon's gate, T1 to T4, is unchanged. `projects.register` and `projects.trust` gain the `gitDirId` comparison; `projects.describe` is a read.

## 6. Threat model (replacing the registration note's §8 rows that change)

| Threat | Before (Code OSS shell) | Now (own shell) |
|---|---|---|
| A compromised renderer rewrites the Workspace Trust model (`content.trust.model.key`) | It could not grant alone: the native click | Gone: there is no model. The click is the only protection, now on an always-offered "Add and trust to run" (click fatigue: RR-114, restated) |
| A repository arrives by archive or shared folder already trusted (T3 by inheritance) | Possible through the model | Gone: T3 is "the window is live", and T1 is the daemon's record set only by main's click |
| A folder or `.git` swapped between inspect and register | `commonDir` re-derived | Also `gitDirId`, so an inode swap is refused (`binding_changed`) |
| A renderer picks the path | It could not: the window's folder | It cannot: main's picker and main's realpath |
| A renderer binds the window to another project | n/a | `open` needs the daemon's confirmation, and the binding grants nothing and is never signed |
| A renderer raises dialogs repeatedly | The per-folder cooldown | Per-window cooldowns after a picker Cancel or any grant Cancel, plus the rates |
| A plugin view's trust question | Its host window's Workspace Trust | `trust.check` is asked for the view's HOST window in that window's epoch (a test) |
| The picker stays over a new document, or holds the queue | n/a | Opened only for the focused window; its result is dropped after a lifetime end or a rebind; the hold lasts until the user closes it (RR-114) |
| `untrust` of any registered project | Only its window's folder | Any registered id (RR-114) |

**RR-114** (main's register, pending owner acceptance) records:
- the unabortable picker over a new document, and its unbounded hold on the shared queue, until the user closes it (other windows' confirmations can expire);
- the widened `untrust` reach (runs and terminals of any registered project);
- the click fatigue on an always-offered "Add and trust to run".

## 7. Messages and schemas

| Change | Shape | Note |
|---|---|---|
| `projects.describe` (main → host) | `{ type, requestId, projectId }` | `sendProject` only (`supervisor.ts` `PROJECT_TYPES`); no protocol method or renderer channel reaches it (a test) |
| `projects.described` (host → main) | `{ type, requestId, ok: true, name, path, trusted } \| { type, requestId, ok: false, code }` | `path` per `absolutePathSchema`, `name` per the journal's name rule, `code` per `errorCodeSchema` |
| `projects.inspected` | gains `gitDirId` | |
| `projects.register`, `projects.trust` (grant) | gain `gitDirId` | Refused `binding_changed` on a `commonDir` or `gitDirId` difference |
| main's log | `window_rebound` (a count) | Closed event (ADR 0011's `binding_changed`, renamed) |
| identity | **no change** | A desktop identity never carries `workspaceId` or a project id |

## 8. Tests (each with a mutant)

- **No renderer message alone registers, trusts or binds a project:** through the real `renderer-ipc`, with hostile payloads and every action. Mutants:
  - a register without the click;
  - a bind from a payload id without `describe`;
  - the add dialog's button index off by one.
- **The identity:** with a bound window, `connectApp` signs no `workspaceId` and no project id; a source pin on `connect-broker` too. Mutant: the binding signed.
- **A rebind leaves everything else alone:** the window's document, sessions, plugin views and in-flight calls all survive an `open` of another project. Mutants: an epoch end on rebind; `window.gone` sent.
- **The picker:**
  - a result returning after a reload or a binding change registers nothing (mutant: applied);
  - a Cancel cools `add` down (mutant: no cooldown);
  - it holds the queue's slot (mutant: a confirmation drawn alongside it).
- **Paths and inodes:**
  - register sends main's realpath (mutants: the clicked spelling; a symlink);
  - a `.git` swapped between the dialog and the register is refused (mutant: `gitDirId` not compared).
- **The trust dialog** shows the daemon's text with a tail-keeping path; T1 is never set by an id alone.
- **`describe`:** reachable only through `sendProject`; strict schema; an unknown or malformed id is answered without echoing it.
- **The plugin-view T3:** a plugin view's `trust.check` is asked for its HOST window (the gate sends no epoch for a plugin view); the host window's lifetime is enforced by `plugins/window-lifetimes.ts`, so a plugin call after its host window ended is refused (a test, with a mutant).
- **Cooldowns:** cycling project ids does not dodge the per-window cooldown.
- **The tier-4 cases, in the keyring job** (the pipeline issues the tier-4 approval BEFORE the handler's trust gate):
  - **(a)** an ended epoch: no call is served and no dialog is drawn (the accept guard). The guard and its mutant are at UNIT level (`window-epochs.test.ts`, "the verifier refuses an ended epoch"). The smoke only OBSERVES that a tier-4 call the unloading document posts draws no dialog: it does not prove the call is delivered, so its smoke-level mutant is not delivered;
  - **(b)** T1 false on a live window (a registered, untrusted project): **refused BEFORE the approval is issued**, so no dialog is drawn that cannot succeed (it would train click-through). The pre-check reads the trust record (T1) and the revokes (T4) in the method's `ApprovalContentHook` (`packages/daemon/src/types.ts`; the pipeline runs it before `manager.issue`, and a throw refuses with no challenge and no dialog), for every trust-gated tier-4 method (`axis.tasks/1.start` first). The gate after the click stays as the second line. Mutants: the pre-check removed (a dialog is drawn); T1 ignored;
  - **(c)** T3 flips false between the spent confirmation and the gate. The smoke proves: the gate asks main's `trust.check` AFTER the spend; the smoke's hook ends the window's epoch in main's registry only (no `window.gone`, so the daemon keeps the connection and only T3 can refuse); main answers false; and the gate refuses `E_CONFLICT untrusted`, which reaches the page. Its smoke mutants (the epoch end removed; the gate ignoring main's answer) must fail it. T3-false-refuses is also pinned at unit level (`project-trust.test.ts`, "each condition refuses on its own"). The push is not served in the harness either way (an unrefused push fails at the git runner), so the empty remote is not the proof;
  - and a registered, trusted project's `tasks.start` reaches `native.confirm`.
- **The pins:** `trust-model.ts` not in `main.cjs`; `admitNewHome` unwired; the Code OSS overlay's own folder source.
- **The binding** is in memory only, pruned at the close and the lifetime end, and never restored after a restart.

## 9. Decided with the review

- **A scripted dialog port, in the smoke bundle only:**
  - it replaces only the DRAWING (the picker and `showMessageBox`); the queue, the epoch and binding capture, main's realpath and the button mapping stay real;
  - it is selected at build time (`smoke-modes`), never by an environment variable, an argument or a file at run time;
  - the bundle test pins its symbols absent from the production `main.cjs`, with a mutant that bundles it;
  - it can also script "return after the epoch ended", for §4's dropped result and the tier-4 case (c).
- **`open` has no dialog:** the binding grants nothing and is never signed, so opening changes only what main's own dialogs act on.
- **The picker's hold is capped at 10 minutes** (`PICKER_HOLD_MAX_MS`), decided with the review of part B: a hang that wedges every tier-4 confirmation is worse than cutting a 10-minute browse.
- **Cooldowns are dropped with a closed window:** safe because main's window ids are never reused (`WindowRegistry`), so a re-created window is a new id and starts fresh only as a new window would.
- **What a dialog shows of another process's words** (a path, the name, the remote) never looks like something else: shortened first with its tail kept, controls, format, invisible and non-ASCII space characters, repeated or edge spaces and double quotes escaped visibly as `\u{..}`; never removed or collapsed by the sanitiser.
