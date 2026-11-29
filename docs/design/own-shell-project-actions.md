# Own shell: project actions and trust without Code OSS (OS-3b)

- **Status:** proposed (contract first, docs only), for an independent review before any code; the code gets its own security review. Decided by master-master under the owner's delegation: the window binding is signed into the connect identity, and a rebind ends the window's epoch (§3).
- **What it decides:** how the own shell adds, opens, trusts and stops trusting a project without Code OSS's workspace. Main draws its own folder picker, the renderer never sends a path, and the window's binding is scoping only.
- **Builds on, and keeps:**
  - `docs/design/project-registration-and-trust.md`: the rule, the record, the dialogs' bounds, the control messages and the trust gate. This note changes only main's side (§4 there);
  - `daemon-host/src/main/project-actions.ts` (Electron-free, built for the Code OSS shell): reused, with a new folder source and the `open` action;
  - `docs/design/own-shell-main-seam.md` §5: sender first, document-bound epochs, `reply()`, the native queue and the lifetime ender.
- **Already done by OS-3.2, so not repeated here:** the identity carries `trusted: false`; `trust.check` is "the identity's window is live in its epoch" and never compares a binding; `axis:projectAction` answers `not_available`; every answer goes through `reply()`.

## 1. A correction carried over from 3.2

`own-shell-main-seam.md` §5 said a trust-dependent tier-4 call needs the window bound to a workspace. That is wrong. The trust gate (`gate/project-trust-gate.ts`) takes the workspace from the REQUEST (`req.workspaceId`), and a desktop identity's `workspaceId` is read only by `handlers/agents.ts` and the unwired `admitNewHome`. What 3.2 lacked was a **registered, trusted project**, which only these project actions can create. The OS-3b must-prove (§8) needs no binding. Section 5 there is corrected in the code PR.

## 2. The renderer's request

`axis:projectAction`, payload as `preload-contract.ts` already parses it: `{ nonce, action }` with `action ∈ { add, trust, untrust, status }`, or `{ nonce, action: "open", projectId }`. A path never crosses the boundary.

Main checks, in order:
1. the sender (`checkAppSender`: app window, exact URL, main frame, not destroyed, the CURRENT document) before any parse; a bad sender gets nothing;
2. the payload;
3. **one action per window at a time**: a second while one runs is answered `busy`. The queue is bounded: at most 4 windows with an action waiting for a dialog, beyond that `busy`. The rates of `project-registration-and-trust.md` §4.1 stay: 6 actions a minute per window, `status` 20 a minute, and the 60 s cooldown after a Cancel or an expiry (keyed by the folder's real path or the project id).

The answer is `axis:projectActionResult { nonce, outcome }` (the closed outcomes there, plus `opened` and `not_found`). It is display only, and goes through `reply()`: the document is re-checked when it is posted, because every action awaits a dialog or the daemon.

## 3. The window binding

- Main keeps, per app window, at most one binding `{ projectId, workspaceId? }`, in memory only (no project store; ADR 0011). It is set only by main: by the `add` flow's own picker, or by `open` with an id the daemon confirmed (§4). It is **scoping only and grants nothing**: T1, the repository binding and T4 stay the daemon's.
- **It is signed into the connect identity:**
  - `workspaceId` (the existing field) when a workspace is bound;
  - `projectId`, a new OPTIONAL strict field that only a desktop identity may carry, when a project is bound. This is the one identity-schema change, and its absence keeps today's shape.
  - `connectApp` mints identities only from the window's CURRENT binding.
- **A rebind ends the epoch.** Binding, rebinding to another project or workspace, and unbinding each behave like a navigation:
  1. main bumps the window's epoch;
  2. it sends `window.gone` for the ended one, so the daemon closes every session of the old binding (`closeSessions`) and refuses its identities at accept;
  3. the renderer reconnects and gets an identity with the new binding.

  Without this, a session of the old binding would keep scoping authority for a project the window has left. A binding entry records the epoch it was set in, and a binding whose epoch is not current is never signed.
- A window's lifetime end (a reload, a dead renderer, the close) clears its binding with its epoch. The new document starts unbound and asks `open` again (the renderer keeps only the project id it showed).

## 4. The actions

The dialogs go through the native queue (`pushChoice`: one at a time with `native.confirm`, 60 s, Cancel at index 0, `defaultId` and `cancelId` 0, `noLink`). Every daemon-supplied string goes through main's sanitiser (`dialog-text.ts`) and is shown labelled, never as main's own words.

- **`add`:**
  1. Main's picker: `dialog.showOpenDialog(win, { properties: ["openDirectory"] })`, modal on the window. A Cancel is `cancelled`.
  2. `projects.inspect { path: picked }`, where `picked` is main's own real path of the chosen folder (`realpath`; the inspect answer is untrusted, for display only).
  3. **Before registering, main compares** the inspect answer's resolved repository path with `picked`. A mismatch is `refused`, and nothing is registered.
  4. The add dialog: "Add this repository to Axis?", with the folder and the remote (sanitised and labelled), and buttons Cancel · Add read-only · **Add and trust to run** (always offered: there is no Workspace Trust model, and the protection is the click).
  5. `projects.register { path: picked, commonDir, trusted }`, where `path` is main's picked path, never a renderer or daemon-echoed one.
  6. On success, bind the window to the new project (§3: the epoch ends, and the renderer reconnects).
- **`open { projectId }`:** a new control message `projects.describe { requestId, projectId }` → `projects.described { requestId, ok: true, name, path, trusted } | { ok: false, code: "not_found" }`. Main binds the window to a confirmed id; no dialog is needed, because opening grants nothing. `not_found` is answered as is.
- **`trust`** (on the window's bound project): `projects.describe` → the trust dialog shows the DAEMON's name and path (sanitised, labelled), never renderer text; Cancel · Trust to run; then `projects.trust { projectId, path, commonDir, trusted: true }`, after `projects.inspect` of the daemon-returned path re-derives `commonDir`. No binding: `no_folder`.
- **`untrust`:** `projects.trust { projectId, path, trusted: false }`, with no dialog (it only lowers privilege).
- **`status`:** the bound project's `status_trusted`, `status_read_only` or `status_not_registered`, with `projectId` only on the first two (as built in S4).

**Dialogs follow 3.2b's rules:**
- the picker and every dialog are aborted by the window's lifetime end (the lifetime ender's hook);
- each carries the epoch and the binding it was asked in;
- a result that arrives after either changed is dropped (nothing registered, trusted or bound), and the action answers `cancelled`.

## 5. What goes, and what stays

- The own shell never reads the Workspace Trust model (`trust-model.ts`). A source pin proves `trust-model.ts` is not in `main.cjs`'s inputs. The Code OSS overlay keeps it until OS-22.
- `agents/service.ts`' default `admitNewHome` (it ANDs `identity.trusted`, which is always false in the own shell) is pinned as unwired, with a test, because `compose-serving.ts` replaces it.
- The daemon's gate, T1 to T4, and `projects.register` / `projects.trust` are unchanged; `projects.describe` is a read.

## 6. Threat model, briefly

- A compromised renderer can ask for every action, but it can only open main's dialogs: no message alone registers, trusts or binds a project. Binding by `open` needs an id the daemon confirms, and grants nothing.
- The click-onto-a-dialog residual of `project-registration-and-trust.md` §4.2 stays (the grant is never the default; the cooldown and the rates apply).
- The picked path is main's, compared against the daemon's inspect result before any register; a renderer or a daemon echo cannot redirect it.

## 7. Messages and schemas

| New | Shape | Note |
|---|---|---|
| `projects.describe` (main → host) | `{ type, requestId, projectId }` | A read of the journal row |
| `projects.described` (host → main) | `{ type, requestId, ok: true, name, path, trusted } \| { type, requestId, ok: false, code: "not_found" \| "unavailable" }` | `name` and `path` are display text: bounded, sanitised again by main |
| identity `projectId` | optional, strict, desktop only | Signed by main from the current binding |

## 8. Tests (each with a mutant)

- **No renderer message alone trusts or binds:** through the real `renderer-ipc` with every action and hostile payloads, no `projects.register`, `projects.trust` or binding happens without a main dialog click (or, for `open`, the daemon's confirmation). Mutants: a register without the click; a bind from a payload id without `describe`.
- **A renderer-chosen id only opens main's dialog:** `trust` after `open` shows the daemon's text, never the renderer's; T1 is never set by the id alone.
- **The picked path:** a mismatching inspect answer refuses the register (mutant: no comparison); register always sends main's picked path (mutant: the inspect echo).
- **The binding and the epoch,** on the real composed host:
  - a rebind closes the old binding's sessions;
  - a session of binding A cannot act as bound to project B;
  - identities are minted from the current binding only.
  Mutants: a rebind without the epoch bump; a stale binding signed.
- **The dialogs:** aborted at a reload; a result after the epoch or the binding changed is dropped (mutant: applied).
- **Limits:** one action per window; the bounded queue answers `busy`; the cooldown (mutants for each).
- **The trust-dependent tier-4 end-to-end, in the keyring job:** a real renderer adds and trusts a fixture repository through main's dialogs (the smoke drives them by aborting or answering through the probe's dialog hook), then `tasks.start`: with `trust.check` false (the window's epoch ended) it is refused before any dialog; with it true it reaches `native.confirm`.
- **The pins:** `trust-model.ts` is not in `main.cjs`; `admitNewHome` is unwired.

## 9. Open for the review

- The probe needs a way to answer main's picker and add dialog in the keyring smoke without a window manager. Proposed: in the SMOKE bundle only, a dialog port that answers from a scripted list (the production bundle has no such code, and the bundle test pins it).
- Whether `open` should also ask a dialog ("Open this project?"). Proposed: no, because opening grants nothing.
