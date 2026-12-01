# Module writes: reasons, user-gated writes and tier 4 through the core (design note)

Status: design; implementation PRs follow the per-pair order. It widens the module seam
(`shell-modules.md` section 7, `packages/shell-core/src/daemon/axisModuleSend.ts`) from reads only to the writes the
Changes module (`axis.changes`, OS-13 then OS-15) needs. It is the security-relevant part of those tickets.

## What this guarantees, said plainly

- A module is first-party code in the shell's realm, the least-trusted code in the renderer (RR-112). One DOM, one
  realm: a module can reach any node, React's internals on those nodes (`__reactFiber$…`, `memoizedProps`,
  `memoizedState`) and every prototype the freeze does not cover.
- **The tier-2 write card stops a buggy module and raises the bar for a compromised one, but it is NOT a boundary.**
  The real limits are:
  - the daemon's own bindings: the reviewed tree, parent and branch for a commit; `versionId`, the hunk ids and the
    compare-and-swap on the file digest for a discard or a restore;
  - the discard backup, which the module cannot erase without a tier-4 release;
  - main's native dialog for the irreversible steps (push, release).
- This is acceptable for the three tier-2 write pairs here (discard, restore, commit) only
  because each is recoverable or bounded: a commit lands on `axis/<slug>` and is undone by a reset; a discard is backed
  up; a restore is compare-and-swap bound. It is recorded in the residual register as RR-121, beside RR-104 and RR-112.
- **Main's native dialog (tier 4) is the only real consent boundary against a compromised module.** The in-app OS-11 card
  is not: per RR-112 a module can answer it.
- The daemon audits a module's writes as the user's shell connection. It cannot tell a module from the core.

## Preconditions (not built yet; each is tracked and none may be skipped)

1. **The core client's write path** (a security-reviewed change of its own). Today `axisDaemonClient.ts:79-123` is typed
   for reads, takes no idempotency key and drops error details. It needs a write-capable request API that takes a key and
   keeps `details.reason` and the `E_APPROVAL_REQUIRED` challenge for the core only. The shell's daemon-call rule gains
   writes with it.
2. **OS-11 wired, with its click path checking the native event.** Today `DecisionCard.tsx:95` wires
   `onClick={props.onApprove}` with no event, and the card's only consumer is the Gallery.
3. **The composer selector fixed:** the core uses `.axis-composer` (`axisApprovals.ts:33`) and the card
   `[data-axis-composer]` (`DecisionCard.tsx:63`). One selector, pinned.
4. **The server side:** DC-4f serving the discard methods (#815; planned on main today), DC-0 for the commit, DC-2 if a
   commit is of a built tree.
5. **D3** (private port delivery, with its Electron smoke) and **the freeze, extended** (Decision 7).

Ticket order: the client write path and OS-11 (both reviewed), then D3, then the extended freeze, then `axis.changes` v0
(OS-13, reads plus commit and push), then the discard pairs (U2 to U4), each pair one reviewed change.

## Decision 1: a closed reason beside the code

- The module gets `{ code, reason? }`. The reason passes only when it is a string in THAT method's closed protocol table
  for that code (`DISCARD_HUNKS_REASONS`, `RESTORE_BACKUP_REASONS`, `RELEASE_BACKUP_REASONS`, `GIT_COMMIT_REFUSALS`,
  `GIT_PUSH_REFUSALS`). Anything else (another method's reason, an unlisted string, a non-string, extra `details` keys)
  is dropped. Never free text, never the daemon's message.
- What reasons reveal, all already within a module's own reads: the class of a path problem (`symlink`, `hard_link`,
  `filtered_path`, `not_owned`), an active run (`run_active`), an untrusted project (`untrusted`), and the discard reply's
  `secretInBackup` (a value). `workspace_not_ready` merges unknown, finalised and removing, so no id is probed.
- Dropped by design, decided per pair: push's `E_UNAVAILABLE push_hooks_unavailable` and its `E_POLICY_DENIED` remote
  refusal have no table entry.
- **A core-owned closed reason `outcome_unknown`:** the pipeline's `in-progress` and `outcome-unknown` (`E_CONFLICT`,
  `pipeline.ts:259-263`) map to it, so the module can tell "refused" from "may have happened". The core never sends that
  action again under a new key; the module points the user at the history.
- `E_APPROVAL_REQUIRED` and its details never pass. On a pair that is not tier 4 (a policy change, a tier-3 elevation)
  the core maps it to `E_POLICY_DENIED` and never starts an approval flow it was not built for.

## Decision 2: keys are the core's, one per user action

- One key per user action (a card decision), minted with `crypto.randomUUID` CAPTURED (bound) at boot, before the first
  module import, so a patched `Crypto.prototype` cannot force key reuse (a stored-reply replay would report a success that
  did not happen).
- The core's own retries reuse the action's key: the tier-4 retry sends the same frozen params plus `approval`
  (`payloadHash` leaves `approval` out, `digest.ts:35`).
- A module calling the pair again with the same params is a new action: a new card and a new key. The daemon then refuses
  on its bindings (`head_moved`, `selection_stale`, `changed`, `plan_changed`) or asks again (push).
- **No automatic tier-4 replay after a reconnect:** a tier-4 replay from another connection asks for approval again
  (`pipeline.ts:273-274`), a second native dialog for an action that may have happened. The core reports
  `outcome_unknown` instead. Below tier 3 a same-key replay returns the stored reply, which is fine.
- "The module has no key to send" holds only after D3 (no port) and with the boot capture. The key never lives in React
  state.

## Decision 3: the tier-2 write card

Every write pair here is a **card write**: the core asks for a decision on a card it draws, and sends on that decision
only. Gesture writes (a module calling within a user activation) are **dropped** from this note: `navigator.userActivation`
lives on an unfrozen prototype, any keystroke in the composer counts as activation, and a gesture binds no content. They
may return only in a note of their own, after `UserActivation` is frozen or captured and activation is scoped to the
module's own route container.

**Construction** (all of it required):

- A **closed shadow root** created by the core at boot, before the first module import, with `attachShadow` captured at
  boot; the card is rendered outside the main React tree (vanilla DOM, or a separate React root inside that root), so no
  write-card handler is reachable from any fiber.
- Shown as a modal `<dialog>` (`HTMLDialogElement.prototype.showModal` captured at boot): top layer, the rest of the
  document inert, a click outside the card does nothing.
- **Native listeners only**, attached with a captured `addEventListener`; no handler in any DOM-reachable prop or
  expando.
- The event read through getters captured at boot (`isTrusted`, `type`, `target`, `currentTarget`, `eventPhase`,
  `detail`), each called with `Reflect.apply`; an illegal invocation is a refusal (the brand-check pattern of
  `call-signal.ts`). Required: `isTrusted`, `type === 'click'`, `currentTarget === button`, and an event being dispatched
  at that moment (`eventPhase` not 0). A plain object never passes.
- **IntersectionObserver v2** (`trackVisibility: true`): `isVisible` must hold for the whole guard time. This catches a
  `pointer-events: none` overlay or a `popover` over the card, and opacity, filter or transform on an ancestor.
- The approvals' existing guard reused: `APPROVAL_GUARD_MS` (500 ms) after the card appeared or moved, and `placed()`
  position tracking (`axisApprovals.ts:36`, `:192-208`).
- **Initial focus on Cancel.** A keyboard click (`detail === 0`) counts only past the guard, counted from the moment focus
  entered the card. No shortcut (no Mod+Enter) for write cards.
- A `MutationObserver` on the host's parent: any move of the host cancels the card.
- `:host { all: initial }` and the `system-ui` font family only. Residual: document `@font-face` rules still apply inside
  the shadow tree, so a module can remap glyphs of a family the card uses; `system-ui` narrows it but does not close it.
- **All gate state in core module-scope closures:** the frozen params, the key, the pending card and the tier-4 retry
  machine. Never in React state, refs or context.

**What the card shows**, all core-derived:

- the module's name from a core table keyed by module id (never manifest or module text), the core-derived workspace name
  and the action in core words. Context for the user, not a security signal: a look-alike card drawn by a module reaches
  no core handler.
- for a discard: the file and hunk counts from the frozen params, plus the file names the core resolves from ITS OWN
  `axis.review/1.diff` read (fileId to path). Residual: a compromised module can show hunk A and send hunk B with the same
  count (RR-104).
- for a restore: counts only (no path is on the wire, by design); uncertain files named as such.
- for a commit: the core-derived workspace name and branch (`expectedBranch` checked against the core's own workspace
  model, not echoed), and the message as escaped text, labelled as the module-supplied message that is committed. The
  card cannot prove the tree is what the module's screen showed.

**Lifetime:** a card expires after 60 s, and closes when the module's context retires (`ctx.dead`), the route changes or
the workspace changes. The module gets `E_CANCELLED`.

## Decision 4: the params are frozen once and used twice

- The core rebuilds each write pair's params per schema: index loops, each length read once, no iterators, own data
  properties only, into a null-prototype object; then checks it against the protocol's request schema; then deep-freezes
  it. `ownData` (one level, `axisModuleSend.ts:41-58`) is not enough for `discardHunks.selection[].hunkIds[]`.
- The card's counts and lines are computed from THAT object, and that object is what is sent (and re-sent on the tier-4
  retry). Nothing the module holds points into it, and it is stored nowhere React can reach.
- The SDK host's own frozen copy (`host.ts:353`) is not relied on.

## Decision 5: tier 4 is the core's, end to end

- **A user act before the first send:** a tier-4 pair (`push`, `releaseBackup`) is sent only after a Decision 3 card
  decision, so a module cannot make main's native dialog appear unprompted (main opens it at challenge issue).
- `E_APPROVAL_REQUIRED` never reaches the module. The core shows the OS-11 card (main opens its native dialog at issue),
  and on approval retries with the approval reference, the same key and the same frozen params.
- **The retry:** no event says the dialog confirmed (OS-11), so the core polls: after 1 s, then backing off, at most one
  outstanding retry, bounded by the challenge's `expiresAt`. A tier-4 call waiting on the dialog holds one of the module's
  `AXIS_MODULE_IN_FLIGHT = 4` slots for up to about 90 s.
- The module sees only `done` (the strict reader's value) or a closed refusal. It learns the dialog's timing (the promise
  settles when the user confirms); accepted.
- No challenge id, digest or approval reference appears in anything the module's callbacks or results receive. That is a
  property of the API, not of the realm: the OS-11 card renders the challenge in the shared DOM. After D3 a module that
  reads one has no port to use it with; the retry machine lives in core closures.
- **Abort:** before the spend, a module abort withdraws the challenge (the pipeline does so, `pipeline.ts:128-137`) and
  closes the dialog. After the spend it does not cancel the action: the core lets it settle, and the module gets
  `E_CANCELLED`.
- No module-reachable path to `axis.approvals/1 resolve`: the SDK refuses that contract in manifests, and the core's
  `AxisApprovalController` stays the only resolver.

## Decision 6: budgets (constants, each with a test on an injected monotonic clock)

| Budget | Value | Why (the user flow) |
|---|---|---|
| Open write cards | one per window, across all modules (and so one per module); a new request while one is open is `E_BACKPRESSURE` | A person decides one write at a time. |
| After a Cancel, Escape or expiry | a 3 s cooldown for that pair | Stops a card reappearing under the pointer straight after a dismissal. |
| Dismissals | 3 within 60 s locks that module's card writes for 5 minutes, or until the user reopens its route | Card fatigue is the attack; a person who dismisses three times did not want them. |
| Write sends | at most 6 a minute per pair | Human-paced discards, restores and commits stay well under it. |
| Tier 4 | at most one outstanding per window from modules; after a deny or expiry a 30 s cooldown, doubling to at most 5 minutes; at most 3 issues per 10 minutes per pair | Caps native-dialog spam (the native queue has one slot, RR-114). |
| The core's own retries | charged to the module's budget, never refused | A user who confirmed natively must not get `E_BACKPRESSURE`. |
| Every send | also charges the #810 message budgets | Unchanged. |

## Decision 7: the pair table, bound to modules

Each write pair is bound in the core to an explicit list of module ids (`pair -> moduleIds`), empty in production until
enable, and pinned. The core table is global today (`axisModuleSend.ts:110`): without the binding, `axis.files` would reach
a write pair by a one-line manifest change.

| Pair | Tier | Trust | Consent | Reasons passed | Key |
|---|---|---|---|---|---|
| `axis.worktrees/1 discardHunks` | 2 | project | card (counts, core-resolved names) | `DISCARD_HUNKS_REASONS` | core, per card |
| `axis.worktrees/1 restoreBackup` | 2 | project | card (counts; uncertain named) | `RESTORE_BACKUP_REASONS` | core, per card |
| `axis.worktrees/1 releaseBackup` | 4 | none (a decision, #815) | card, then OS-11 card and main's dialog | `RELEASE_BACKUP_REASONS` | core, per action |
| `axis.git/1 commit` | 2 | project | card (workspace, branch, message as text) | `GIT_COMMIT_REFUSALS` | core, per card |
| `axis.git/1 push` | 4 | project | card, then OS-11 card and main's dialog | `GIT_PUSH_REFUSALS` | core, per action |

Read pairs the module needs: `axis.review/1` `diff`, `content` and `hunks`; `axis.review/1 build` (declared `read` but
it writes git objects and registers a tree, so it gets a budget line of its own); `axis.git/1 pushPlan` (tier 1: its
findings carry display paths and rule names, never matched text); `axis.worktrees/1` `discardOperations` and
`discardOperation`. `axis.review/1 complete` (a tier-2 write) is excluded. There is no `axis.review/1 open`.

**Project trust:** for tier 4 the daemon refuses an untrusted push before any challenge. For tier 2 the core does not
decide trust: an advisory pre-check from its own projects model (never module input) avoids a card it knows will be
refused, and the daemon's `untrusted` stays the gate (the module sees `E_CONFLICT/untrusted`).

The `module-pairs.test.mjs` pin splits: read pairs stay `read` and tier 1 or lower; write pairs equal this table (side
effect, tier, gate kind, allowed module ids) against `lookupMethod`.

## Decision 8: enabling

`axis.changes` stays out of `FIRST_PARTY_MODULES`, the module table and `MODULE_PACKAGES`, and every write pair's allowed
ids stay empty in production, until all of this holds:

1. D3, with its Electron smoke.
2. The freeze, extended to the `Event` family (`Event`, `UIEvent`, `MouseEvent`, `PointerEvent`, `KeyboardEvent`,
   `FocusEvent`), `Crypto`, `UserActivation` and `Navigator`, `IntersectionObserver` and its entry, `HTMLDialogElement`,
   `ShadowRoot` and `MutationObserver`; or every getter and method the gate uses captured at boot, with a test that the
   captures happen before the first module import.
3. The card as in Decision 3.
4. OS-11 wired, with the event checked.
5. The core client's write path.
6. The server side: DC-4f (#815), DC-0, DC-2 where a built tree is committed.
7. **A runtime fail-closed check:** the gate refuses every write pair (`E_POLICY_DENIED`, nothing sent) unless the
   boot-time lockdown markers hold (the prototypes frozen or captured, the private port live). A premature enable cannot
   make writes work.

Pins: `axis.changes` absent from the three lists, with the comment "enable after D3 and the extended freeze
(module-writes.md Decision 8)"; write-pair allowed ids empty in production; `main.tsx` never passes `firstParty` (the dev
prop through which development and smoke pages widen the list); the boot-order pin. The lockdown note's queue gets the
line.

## Tests the implementation PRs must contain

Core unit tests (shell-core), through the real `createModuleSend` path, with a fake client that records sends:

- A write pair with no card decision is refused closed (`E_POLICY_DENIED`) and nothing is sent.
- A write pair from a module not in its allowed ids is refused (`axis.files` with a write pair in its manifest).
- One decision gives exactly one send; a second call during the open card is `E_BACKPRESSURE`; a second click on the same
  card sends nothing.
- The gate refuses a plain object `{ isTrusted: true, type: 'click', target: button }` (the brand check), a real event
  whose `target` getter was redefined on a test prototype (the captured getters), and an event replayed after its dispatch
  (`eventPhase` 0).
- Params changed after the call (a getter, a Proxy, a nested array) leave the sent payload and the card's counts equal to
  the checked copy; the copy is deep-frozen. An out-of-schema shape (nested and top level) is refused before any card.
- Keys: one per card; the same on the tier-4 retry with `approval` added; a new one for a new card; a constant-returning
  `crypto.randomUUID` patched after boot does not change them.
- Reasons, for every write pair: a listed reason passes; another method's, an unlisted string, a non-string and extra
  `details` keys are dropped; `in-progress` and `outcome-unknown` become `outcome_unknown`; `E_APPROVAL_REQUIRED` on a pair
  that is not tier 4 becomes `E_POLICY_DENIED`.
- Tier 4: `E_APPROVAL_REQUIRED` never reaches the module; no challenge id, digest or reference reaches its callbacks or
  results; a retry before native confirmation spends no module budget and is not refused on an empty budget; abort before
  the spend withdraws and after it settles (the module sees `E_CANCELLED`); no automatic replay after a reconnect; a second
  push while one waits is `E_BACKPRESSURE` with no second challenge issued.
- Every budget of Decision 6 on an injected clock.
- With the lockdown markers absent, every write pair is refused and nothing is sent.

Pins: the split `module-pairs.test.mjs`; `axis.changes` absent from the three lists; write-pair allowed ids empty in
production; `main.tsx` never passes `firstParty`; every capture and freeze before the first module import.

Renderer and Electron smokes (Chromium, like the files smoke), with a development-only hostile module:

- `element.click()` and `dispatchEvent` on the card's button send nothing; the module cannot reach the card's nodes
  (`querySelector` misses, the host's `shadowRoot` is `null`, walking `__reactFiber$` from the module's nodes finds no
  write-card handler).
- A `pointer-events: none` overlay and a `popover` over the card: a real click (xdotool on Xvfb) on the button sends
  nothing.
- The host moved, or an ancestor given `opacity`, `transform` or `filter`: the card closes, or its click is refused.
- A card appearing under the pointer and clicked within 500 ms sends nothing; a space typed in the module's input as the
  card opens does not confirm.
- A module looping `push`: at most one native dialog, and the cooldown holds.
- After D3: a module's window `message` listener sees no port during a write flow.
