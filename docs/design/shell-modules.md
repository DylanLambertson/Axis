# Shell modules: manifest, registry, lifecycle, intents and switch-off (OS-7)

Status: PROPOSED (design note before code). Ticket: OS-7 in `own-shell-plan.md`. Decides the module contract that ADR 0011 Decision 3 ("The module contract") sketches, so that `axis.files`, `axis.changes`, `axis.terminal`, `axis.diff` and `axis.code` (and later a non-code module such as `axis.social`) are built against one fixed surface.

## 1. Scope and what this is not

In scope: the manifest format (version 1) and its reader; the registry and the reserved names; one lifecycle state machine; the activation context, including the terminal session service; intents; the per-module daemon allow-list; switching modules off; the closed diagnostic vocabulary; the acceptance tests, including the OS-20 pins this design depends on.

Not in scope: any module's own UI (OS-13 onward); project kinds (ADR 0011 open question 1); the settings store itself (OS-4, main); **third-party or plugin UI code**, which stays ADR 0008 plugin views in sandboxed frames and is never a module.

**Modules share the core's realm.** A module is first-party code in the trusted renderer bundle. It runs in the same JavaScript realm and the same DOM as the core, with the renderer's full authority. Nothing in this note is a sandbox. The context (section 6), the allow-list (section 7) and the authoring rules (no preload, no port, no other module, no core region) are **conventions**, enforced by review and by the syntax pins of OS-20 (section 11), not by any runtime boundary: a buggy or compromised module could still change the approval surface, move focus, patch shared prototypes or interfere with another module. That is residual **RR-112** (section 12), under A10 ("the renderer is the user", RR-16). The controls that hold regardless are outside the renderer: **the daemon's policy stays the only authority** on every call, and native confirmation exists only at tier 4 and above (`ChallengeManager.issue` in `packages/challenge/src/manager.ts`: `native = tier >= 4`; `createApprovals` `issue` in `packages/daemon-host/src/gate/approvals.ts`: the native step). Tiers 1 to 3 are resolved in the renderer, so a compromised module can approve them (RR-92 shows the consequence for tier 3); CSP and Trusted Types stop particular code- and HTML-loading sinks but do not isolate first-party code that already runs.

## 2. The manifest (version 1)

The manifest is data only. It lives in its own file of the module package (`manifest.ts`), which imports nothing but `@axis/shell-sdk` types (pinned, section 11), so the shell can read every manifest at start, draw nav items and route intents, without loading any module's code.

```ts
interface ModuleManifest {
  readonly manifestVersion: 1;
  readonly id: string;          // section 3
  readonly version: string;     // "MAJOR.MINOR.PATCH", each 0..999; shown nowhere
  readonly title: string;       // section 2.2; through localize(`module.${id}.title`, title)
  readonly requires: {
    readonly contracts: Readonly<Record<string, readonly string[]>>; // "axis.review/1" -> ["diff", "content"]
    readonly topics?: readonly string[];                             // axis.events/1 topics, section 7
    readonly services?: readonly "terminal-sessions"[];              // section 6.1
  };
  readonly contributes: {
    readonly navItems?: readonly NavItem[];
    readonly routes?: readonly Route[];
    readonly workspaceTabs?: readonly WorkspaceTab[];
    readonly projectHomeSections?: readonly Section[];
    readonly commands?: readonly CommandContribution[];
    readonly settings?: readonly SettingContribution[];
    readonly intents?: readonly IntentHandler[];
  };
}
```

### 2.1 Contribution schemas (closed keys)

Every object below has exactly these keys (`?` optional); any other key, a missing required key or a wrong type refuses the whole manifest (`manifest_shape`). A **suffix** matches `^[a-z][a-z0-9-]{0,30}$`; a contribution's full id is `<moduleId>.<suffix>`. Suffixes are unique per kind within a manifest (`manifest_shape`); collisions with another module or the core refuse the whole manifest (`contribution_collision`). Nothing is registered from a refused manifest.

| Kind | Keys | Rules |
|---|---|---|
| `NavItem` | `id`, `title`, `icon`, `route`, `order?` | `route` names one of this manifest's routes without `workspace`; `icon` is one of the shell's closed icon names (`@axis/ui`); `order` 0..100, default 50; at most 4 |
| `Route` | `id`, `title`, `workspace?` | URL `#/m/<name>/<id>` (`<name>` is the module id after `axis.`), or `#/m/<name>/<id>/<workspaceId>` when `workspace: true`; at most 16 |
| `WorkspaceTab` | `id`, `title`, `route`, `order?` | `route` names a route with `workspace: true`; at most 8 |
| `Section` | `id`, `title`, `order?` | a project home section; at most 8 |
| `CommandContribution` | `id`, `title`, `chord?` | `chord` in `@axis/ui`'s `parseChord` syntax; the command registry refuses the same gesture in the same scope on the user's platform (OS-6); at most 64 |
| `SettingContribution` | `id`, `title`, `type`, `default`, `values?` | `type` is `boolean` or `enum`; `values` (enum only) 1..8 suffixes; `default` matches the type; at most 32 |
| `IntentHandler` | `intent`, `priority` | `intent` from section 8; `priority` a safe integer 0..100; at most one handler per intent per module |

**Binding.** The manifest declares; `activate` binds the code: `ctx.bind.route(id, Component)`, `ctx.bind.section(id, Component)`, `ctx.bind.command(id, run)`, `ctx.bind.intent(intent, handler)`. Binding an id the manifest did not declare is refused (`contribution_invalid`). A contribution still unbound when `activate` settles shows the module's failure sentence where it appears and records `bind_missing`; the rest of the module works.

### 2.2 Strings and limits

`title` and every contribution title: 1 to 48 UTF-16 code units, no control (C0, C1, DEL), format (bidi, zero-width) or line-separator characters. Other strings at most 128 code units. At most 16 modules. Per manifest: at most 8 contracts with 16 methods each, 8 topics, and the per-kind limits above. Every limit is checked at its boundary: one over refuses the whole manifest (`manifest_shape`).

## 3. Ids and reserved names

- A module id matches `^axis\.[a-z][a-z0-9-]{0,30}$` (for example `axis.changes`). It is internal and never shown.
- **Reserved are the core's own namespaces, not daemon contract names.** `CORE_IDS` in `@axis/shell-sdk` lists them: `axis.core`, `axis.shell`, `axis.frame`, `axis.palette`, `axis.go`, `axis.region`, `axis.home`, `axis.workspaces`, `axis.agents`, `axis.tasks`, `axis.states`, `axis.settings`, `axis.notifications`, `axis.projects`, `axis.messages`, `axis.pages`, `axis.approvals`, `axis.audit`, `axis.events`, `axis.modules`. A module id in this list is `id_reserved`. A module **may** share its own daemon contract's stem: `axis.files` uses `axis.files/1` and `axis.social` uses `axis.social/1`, as ADR 0011 promises.
- **The reserved list covers the frame, by test.** Every core command id (today `axis.palette.open`, `axis.go.<route>`, `axis.region.next`, `axis.region.previous`) starts with a `CORE_IDS` entry followed by `.`; every core route id (`home`, `workspaces`, `agents`, `tasks`, `states`) is `axis.<route>` in `CORE_IDS`. The test reads the registry the frame builds and `routes.ts`, so a new core command or route outside the list fails it.
- **Duplicates.** A second manifest with an id already registered is refused (`id_duplicate`); the first keeps working.
- Contribution ids are namespaced by the module id and module routes live under `#/m/`, so a module cannot shadow a core command, route or setting.

## 4. Reading a manifest: one snapshot, never the live object

The registry reads each manifest once, into a fresh, deeply frozen snapshot, and uses only the snapshot from then on. Modules are first party, but the reader is defensive at little cost.

1. An object must have exactly `Object.prototype` or a `null` prototype; an array exactly `Array.prototype` (`Array.isArray` and the prototype check). A value from another realm has another prototype and is refused.
2. Own keys are listed once with `Reflect.ownKeys`. Each must be a string of the closed key set of its position (section 2.1); symbols and unknown keys are refused.
3. Each value is read through `Object.getOwnPropertyDescriptor`. An accessor is refused and never run. Inherited properties are never read, so a getter on a prototype and `toJSON` are not consulted.
4. **Arrays: the length first.** `length` is read from its own data descriptor and compared with that position's cap **before** any index is inspected; an oversized length refuses without traversal. Then each index `0..length-1` must be an own data property, and no other own key may exist (holes and extra keys are refused).
5. An object or array met twice (a repeated reference or a cycle) is refused; nesting is at most 6 levels.
6. Everything runs inside one `try`. A throwing or revoked Proxy (any trap: `ownKeys`, `getOwnPropertyDescriptor`, `getPrototypeOf`), or any other exception, refuses the manifest (`manifest_unreadable`). The thrown value is never read, stringified or logged. A Proxy whose traps answer consistently is read like an object; each key is inspected exactly once, so a trap that changes its answer is never asked twice.
7. Values are checked by type and pattern and copied into new frozen objects and arrays; the snapshot shares no object with the input.

**Diagnostics never echo the input.** A refusal carries one code (section 10) and the module's index in the module table. The same code and index are all the developer console gets.

**Registration keeps only the snapshot.** A later change to the original object (a contract added to `requires`, a getter installed, an array pushed) changes nothing: the allow-list, contributions and intents all come from the snapshot.

## 5. Lifecycle: one state machine per module per window

The **app entry** (`apps/desktop/renderer/modules.ts`) is the only place that knows the modules: for each, a static import of its manifest file and a literal loader `load: () => import("@axis/module-<name>")` (pinned, section 11). The core never imports a module or a manifest.

**State.** Each module has, per window: `enabled` (from the setting, section 9); a generation counter `g`, raised on every switch on and every switch off; the **import cell**, empty, pending, loaded or failed, filled at most once per window; the **activation** of the current generation, none, pending, active or failed; and the context `ctx_g` of that activation.

| State | Meaning | Leaves by |
|---|---|---|
| `disabled` | switched off; nothing shown; intents refused | switch on: `g++`, to `idle` (or to `failed` if the import cell or a past activation failed) |
| `idle` | enabled, not active in this generation | first use: to `starting` |
| `starting` | the import, then `activate(ctx_g)`, in flight | settles: `active` or `failed`; switch off or window close: to `disabled` at once |
| `active` | `activate` resolved for `g` | switch off or window close: to `disabled` |
| `failed` | the import or an activation failed | reload only; switching off hides it, switching back on shows `failed` again |

**Rules.**

1. **One import per window.** The first use calls `load()` once and caches its promise in the import cell. Concurrent first uses share it. An import already requested cannot be cancelled or unfetched; switching off does not stop it.
2. **Activate once per enabled generation.** In `starting`, after the import settles, the registry checks that `g` is unchanged and the module is enabled; if not, it stops and activates nothing. It then calls `activate(ctx_g)` once; concurrent uses in the same generation share that one activation. After it settles the registry checks `g` again: if it changed, `ctx_g` is already closed (rule 3) and the late result publishes nothing.
3. **Retiring a context is one operation**, `retire(ctx)`, used by switch-off, window close and activation failure, and idempotent: a second call on the same context does nothing. In order: the context is **marked dead first**, before any cleanup or module callback runs; its intent handlers, commands, bound routes and sections, event subscriptions and setting listeners are unregistered (including whatever `activate` registered before it failed); its open routes show the switched-off or failed state; its in-flight daemon calls are aborted and their replies dropped; its terminal sessions and pending session requests are closed (section 6.1); then its disposables run in reverse order of registration, **each exactly once**, each in its own `try`, a throw counted as `dispose_failed` and the rest still run. **Every context member checks liveness:** a registration, bind, daemon call, subscription or session request on a dead context is refused (`module_disabled`) and sends nothing. That includes calls made by a disposable during cleanup and by an `activate` still running after its context was retired.
   **Switch off is synchronous and total:** it raises `g` and retires `ctx_g` before returning.
4. **Failure is permanent per window, and retires before it shows.** A rejected import (`load_failed`), an `activate` that throws or rejects (`activate_failed`), or a namespace without an own data `activate` function (`load_failed`) first retires the current context (rule 3, so nothing `activate` registered, subscribed, called or opened before failing stays live) and then puts the module in `failed` until the window reloads. Switching it off and on does not reset this. **A late failure from an old generation** (an `activate` of a context already retired by a switch-off, rejecting after a later generation started) also sets `failed`, and retires the context of the current generation if there is one: the module's code has failed, so no context of it stays live under the failed state. Retirement acts on the contexts it names, never on a newer one by mistake: each context is retired at most once. A rejection reason is never read, awaited as a thenable or inspected (a Proxy or a getter-bearing value is caught as is). Where its contributions appear they show one fixed sentence: "This part of the app could not start. Reload the window to try again."
5. **Window close** is a switch off of every module.
6. **Bounds.** `activate` has 10 seconds (`ACTIVATE_TIMEOUT_MS`): past that the module is failed (rule 4: retired, then latched `failed`), whatever the activation does later. An intent handler has 5 seconds (`HANDLER_TIMEOUT_MS`): past that dispatch answers `intent_timeout` (the handler is not stopped; its later result is ignored). A switch-off answers a pending first use and a pending dispatch of that module at once, without waiting for a hung `activate` or handler. A module's failure is reported once, however many late failures follow.

## 6. The activation context

`activate(ctx)` receives, and a module uses, only:

| `ctx` member | What it is |
|---|---|
| `ctx.daemon` | a daemon client limited to the snapshot's `requires.contracts` (section 7) |
| `ctx.events` | subscriptions to the snapshot's `requires.topics` only (section 7) |
| `ctx.terminals` | the terminal session service, only when `requires.services` lists `terminal-sessions` (section 6.1) |
| `ctx.bind` | binding of the manifest's declared routes, sections, commands and intents (section 2.1) |
| `ctx.router` | navigation to the module's own routes and to core routes by id, never by a path the module builds |
| `ctx.intents` | `dispatch(intent, payload)` to other modules (section 8) |
| `ctx.settings` | reads and change events of the module's own declared settings |
| `ctx.ui` | the `@axis/ui` primitives and the localisation function |
| `ctx.disposables` | a store closed with the context |

**What a module never gets:** a raw daemon client or `request`/`call` of its own, the preload global, a message port, the `axis.approvals/1` or `axis.audit/1` contracts, another module's context, or a way to render into a core region (the top bar, the rail outside its nav item, notifications, the approval surface). These are authoring rules checked by review and by the OS-20 pins (section 11), not runtime impossibilities (section 1).

### 6.1 Terminal sessions

`axis.terminal` needs a terminal's bytes, which travel over DC-3b's main-brokered data port, not over a daemon request. The port, the nonce and the connection name stay in the core: the **one bridge module** of the connect path (the single entry of OS-20's `PORT_MODULES`, OS-3.2b and DC-3b) owns the whole admission of a session. A module gets only a session adapter:

```ts
ctx.terminals.open(terminalId): Promise<TerminalSession | TerminalRefusal>
type TerminalRefusal = { refused: "not_available" | "invalid" | "refused" | "closed" };
interface TerminalSession {
  write(data: string): void;              // input
  resize(cols: number, rows: number): void;
  onData(listener: (data: string) => void): Disposable;
  onClose(listener: (reason: TerminalCloseReason) => void): Disposable;
  dispose(): void;
}
```

**Admission, owned by the bridge (not the module).** `open(terminalId)` takes any terminal id the module learned through its permitted paths: `axis.terminals/1.open` or `list` through `ctx.daemon`, a run row, or an `openTerminal` intent. It needs no attach of the module's own, because the module cannot make one (attach takes a connection name it never sees). The bridge, for this context:

1. checks the id matches `@axis/protocol`'s terminal id (`pty_` and 32 hex digits), else `invalid`;
2. asks main through the preload's `terminalPort(nonce, terminalId)`; main mints the connection name for this window and epoch, brokers the data port and answers with it (DC-3b section 2); a refusal or no answer is `refused`;
3. calls `axis.terminals/1.attach { terminalId, conn }` itself, through the core's client, as a core call (it is the bridge's daemon-call entry on the daemon-call allow-list, reviewed with the bridge, never a module's): the daemon's policy, main's served, window, epoch and watermark checks and DC-3c's revocation checks decide, and stay the authority; a refusal is `refused`;
4. starts the data framing on the port;
5. after **each** of these awaits, checks the context is still live; if it was retired meanwhile, it closes the port and answers `closed`, so no late grant, attach or output reaches a dead context. Closing the port is all the bridge does and all it can do: the renderer has no control channel (the pinned preload exposes `connect`, `projectAction`, `terminalPort` and `openExternal` only). The rest is DC-3b's existing path: the pty process reports the connection closed, and the daemon's retirement removes its entry, returns its charge and sends `drop-conn`. `terminal.conn.drop` stays main's own, for its pending-broker failures;
6. only then hands the module the session.

So the order a test observes is: port brokered and ready, then the daemon attach, then the data attach, then the session delivered. A module cannot name `attach` in its `requires.contracts` (`contract_not_allowed`): the method is the service's. The bridge keeps the set of sessions it admitted for the context; a module's own `axis.terminals/1.open` gives it an id, not a grant.

**Satisfiable only with DC-3b's final wiring.** A session can succeed only through DC-3b's real broker and attestation path, wired end to end (its PR 4b). Before that, or whenever `axis.terminals/1` is not served or main's broker only refuses, `open` answers `not_available` and nothing else: no substitute grant, no fallback port. An OS-7 adapter that always answers `not_available` may land first; it does not count as terminal integration.

- `resize` takes safe integers in DC-3b's bounds.
- A session belongs to its context. Retiring the context (rule 3) closes every session and every pending `open`: later output is dropped, later input and resizes are refused, listeners are not called again. A trust revocation (DC-3c), `window.gone`, the pty's exit or the port closing closes the one session it concerns with a closed `TerminalCloseReason` (`exited`, `revoked`, `refused`, `closed`) and nothing else; other sessions of the same context keep working.
- `requires.services` is the closed list `["terminal-sessions"]` in version 1; a module without it has no `ctx.terminals`.

## 7. The per-module daemon allow-list and event topics

- `requires.contracts` names each contract with its version and the methods the module calls: `{ "axis.review/1": ["diff", "content"] }`. Each contract must be one `@axis/protocol` defines and each method one it has (`contract_unknown`). `axis.approvals/1` and `axis.audit/1` are refused (`contract_not_allowed`): approval cards, their resolve and the audit view are core only.
- `ctx.daemon.request(contract, method, params)` refuses a pair outside the snapshot's list **before anything is sent** (`contract_not_allowed`). Both must be primitive strings (an array, a boxed string or an object with its own `toString` is refused), so the value checked is the value sent. `params` is plain data (objects, arrays, strings, finite numbers, booleans, `null`; own data properties; no cycle) read once into a frozen copy before the send, else `E_INVALID_ARGUMENT` with nothing sent. Replies go through shell-core's readers; each module gets its own frozen copy of the read data, never a raw reply, and a failure as one of the core's closed call codes (`DaemonError`), never the core's or the daemon's own error value. A refusal by the core's own registries (a duplicate command, a subscription over its budget) reaches the module as `contribution_collision` or `topic_not_allowed`.
- **Per-call cancel.** `ctx.daemon.request(contract, method, params, { signal })` takes an optional fourth argument, read once: undefined, or a plain object whose only own key is `signal`, a real `AbortSignal` by the brand check of the intrinsic `aborted` getter (shell-sdk `call-signal.ts`); anything else is `E_INVALID_ARGUMENT` with nothing sent. (Chromium's WebIDL check refuses a Proxy around a signal; Node's getter lets one through, and `AbortSignal.any` then refuses it, also as `E_INVALID_ARGUMENT`. A real signal from another realm of the page, such as an about:blank frame's, passes Chromium's check and cancels like any other: the files smoke pins both in Chromium.) An already-aborted signal is `E_CANCELLED` with nothing sent. An abort mid-call is `E_CANCELLED` at once, one cancel frame reaches the daemon, and the module never gets the late value, in either order of abort and reply. Each call has its own signal, `AbortSignal.any` of the module's and the context's: it reads their internal state only and adds no listener to the module's signal, and the sources hold it weakly, so after a garbage collection a long-lived module signal keeps nothing alive for a call that has ended (right after 10,000 calls the weak entries are still there; a second later they are gone). The files module cancels the listing and the read it no longer wants. A call made from inside the module's OWN abort listener (one it added to the signal before the call) still sees its slot taken: the module's listener runs before the core's, which frees the slot.
- `requires.topics` lists `axis.events/1` topics from the protocol's closed topic list (at most 8); `ctx.events.subscribe(topic)` refuses any other (`topic_not_allowed`). `approvals` and `audit` are refused in `requires` (`topic_not_allowed`) like their contracts, although their event bodies carry no content. Each subscriber gets its own frozen copy of each event.
- This list keeps a module's surface explicit and reviewable. It is not a security boundary (section 1): the daemon checks every call against its own policy.
- **The core's own table.** A module reaches a pair only when it is in BOTH the core's closed table of module-reachable pairs (`packages/shell-core/src/daemon/axisModuleSend.ts`: v0 `axis.files/1 list|stat|read`, `axis.projects/1 list`, `axis.worktrees/1 list`, reads only, pinned against the protocol's side effects) and its own manifest. The core rebuilds each call's params from checked values (each own data property read once; the files path rules of section 8; the protocol's cursor form) and never sends the caller's object, refuses `reveal`, and allows a module at most 4 calls in flight (`E_BACKPRESSURE` past that), since modules share the shell's daemon connection. An abort frees the call's slot as soon as its cancel frame is queued.
- **Message budgets.** The daemon closes a connection that floods it (100 messages a second, a burst of 200; past 50 violations, which never decay), and that connection is the shell's and every module's. Only the MODULES are budgeted (shell-core `axisRateBudget.ts`, on a monotonic clock): a module's call is charged one message when sent and one more only if it is cancelled before it settles (its cancel, never refused: it may go into debt, so a request-and-abort loop pays for both). Each module has 15 messages a second with a burst of 30, and all of a window's modules together 20 a second with a burst of 40; past either, a call is `E_BACKPRESSURE` with nothing sent. The shell's own calls are not budgeted; its home poll paces itself in groups of 10 projects (at MAX_POLLED_PROJECTS, about 77 messages a second), so the shell plus the modules stay under 100 a second and their bursts under 200 (the margin assumes the shell's other callers, the screens besides the home poll, stay near 20 messages a second; a new shell caller that polls must pace itself the same way). What holds: a module's loop never closes the connection and never slows the shell; it does slow the other modules, which share 20 a second (one module ships today). The files start page asks a Busy call again, 10 times 300 ms apart and at most 10 s in all (then a Busy row with Try again), so 50 projects show 50 rows. The renderer port client keeps a cancelled call's id until its one late answer or its timeout (never forgetting one early, so no late answer counts as a stray) and refuses a new call while 64 such answers are due: a daemon that stalls and never answers cancels can so make one module's calls (and every call) Busy for at most `maxTimeoutMs` + 5 s, 35 s, a bounded denial of service within RR-112.
- **A target is not tied to the route.** A module routed to one workspace may name any workspace or project the daemon serves in a `target`; the core does not narrow it to the route's workspace. What a target may read is the daemon's decision on every call (its own checks of the target and the path), as for the core's own reads. This is part of RR-112: a module is first-party code, and the route is navigation, not a grant.

## 8. Intents

| Intent | Payload (closed keys) |
|---|---|
| `openFile` | `{ workspaceId, path, line? }` |
| `openDiff` | `{ workspaceId, fileId? }` |
| `openTerminal` | `{ workspaceId, terminalId? }` |

- `workspaceId` matches the shell's id pattern (`AXIS_ID_PATTERN`, the journal id), `fileId` the `axis.review/1` file id pattern, `terminalId` the protocol's terminal id. The reader that checks them lives in the core (`@axis/shell-sdk`'s runtime); modules import protocol types only.
- `path` is worktree-relative: `/`-separated, no backslash, not starting with `/`, no drive letter (`C:`) or UNC prefix, no empty, `.` or `..` segment, no control (C0, C1, DEL), format or line-separator character, at most 4096 bytes as UTF-8; it is taken as is, never percent-decoded or normalised. `line` is a safe integer from 1 to 10,000,000. An absent optional key means "not given"; `undefined` as a value is refused.
- The payload is read like a manifest (section 4: own data properties, closed keys, one try, a snapshot) before dispatch; a bad payload is `intent_invalid` and reaches no handler. The handler gets the snapshot, so a change to the caller's object after dispatch changes nothing.
- The handler is the enabled module with the highest priority for that intent; a tie goes to the module listed first in the module table. With `axis.code` enabled, `openFile` lands in the IDE view (priority 50); without it, in the files viewer (priority 10). Dispatch starts the chosen module if needed (section 5) and calls the handler it bound.
- No enabled handler: `no_handler`; every handler switched off: `module_disabled`; an unknown intent name: `intent_unknown`. Each shows a fixed sentence and never the payload. The daemon still refuses a path outside the worktree on its own (`axis.files/1`).

## 9. Switching modules off: the setting

- One setting per module, `modules.<id>.enabled`: boolean, default `true`, application scope, stored in main's settings store (OS-4) and read through main's settings answer; until OS-4 lands, the built-in default only, with no persistence.
- **Only the core's settings page writes it**, by a core command; a module has no access to it (it is not one of the module's declared settings) and no `ctx` member reaches it.
- A disabled module's loader is never called, its contributions are not shown or registered, a link to one of its routes shows the core's "This part of the app is switched off" state with a Settings action, and its intents are refused (section 8). Switching a loaded module off follows section 5 rule 3; the code stays in memory until reload, and the settings page says "Reload to free memory".
- With every optional module switched off, the core scenarios pass (ADR 0011 C2').

## 10. Diagnostic vocabulary (closed)

`manifest_unreadable`, `manifest_shape`, `version_unsupported`, `id_invalid`, `id_reserved`, `id_duplicate`, `contract_unknown`, `contract_not_allowed`, `topic_not_allowed`, `contribution_invalid`, `contribution_collision`, `bind_missing`, `load_failed`, `activate_failed`, `dispose_failed`, `module_disabled`, `intent_unknown`, `intent_invalid`, `no_handler`, `intent_timeout`. Each has one fixed sentence through `localize`. None carries text from the manifest, the module, a thrown value, the payload or the daemon; a diagnostic sink (the console included) gets the code and the module's table index only.

## 11. Prerequisites and acceptance tests

**OS-7 code needs OS-20 part 1 merged first and lands with OS-20 part 2's module checks.** These pins, not the context, are what keep modules within their declared surface (section 1):

1. **The walk covers every module.** A `MODULE_PACKAGES` list joins `RENDERER_PACKAGES` in `test/packages/renderer-packages.mjs`, and every module package's sources are walked by the renderer boundary rules (R1 to R4). The walk is also derived from the production bundle's inputs (OS-20 part 2): a source the bundle reads that the walk does not is a failure.
2. **Only the bridge reaches the connection.** The bridge module is the single `PORT_MODULES` entry and the only importer of the connected client and the terminal port; non-literal daemon calls exist only in the reconnect core.
3. **Module imports.** A module imports only `@axis/shell-sdk`, `@axis/ui`, `@axis/ui-editor`, `react` (exactly: its views are React components; the build emits `react/jsx-runtime`), `@axis/protocol` types and its own files: never `@axis/shell-core`, another module, `react-dom`, the preload or `electron`. No package but the renderer's module table imports a module (`@axis/module-*`). A manifest file's static import graph reaches only `@axis/shell-sdk` types, so it cannot pull its module's code into the initial chunk.
4. **Loaders.** `modules.ts` holds only literal `import("@axis/module-<name>")` loaders; a URL, computed or relative-outside-a-module import, or plugin code in the renderer, fails.
5. **Allow-list equality.** The daemon-call rule runs on module sources: their `ctx.daemon.request` calls are literal pairs, and the pairs in a module's source equal its manifest's `requires.contracts`. A second rule runs on the type checker (`scripts/lint/module-typed.mjs`): a TypeScript Program over each module's `src/` (not its tests, which may use fakes), refused whole on any diagnostic, an unresolved `ModuleContext`, a missing source, a declaration file (`.d.ts` or `.d.<ext>.ts`), a script that is not `.ts` or `.tsx`, or a `node_modules` or `@types` directory or symbolic link in `src/`; the scan never takes the package's compiler options but type-checks with its own complete set (the build's checking flags, `jsx: react-jsx`, NodeNext resolution, no global types), so no option can make the program it types differ from the one the module runs as, and a package tsconfig that sets any option the build does not set, or another value, is refused (`module tsconfig sets <option>`). The lint expects `node_modules` at its real path: through a symbolic link React's declarations have another path, and the rule refuses the module's React calls (it fails closed). The rule allows the smallest capability: a value that holds the daemon has one of two exact types, matched by symbol, `ModuleContext` or `Pick<ModuleContext, "daemon">`, and stands only as a parameter declared with one of them; as an argument to the module's own function, constructor or component (with a body) whose parameter or prop is declared with one of them; as `x.daemon.request(<literal>, <literal>, ...)` or a call of another `ModuleContext` member whose result does not hold the daemon; in a React hook's dependency array, by name; or in a comparison, `!` or `typeof`. Every other place is refused, and so is every declaration whose type holds the daemon by structure (a variable, field, property, binding, return, type, interface, class or type parameter, a library generic such as `Map<string, ModuleContext>` included): a context is never stored, returned, widened or cast. A closure that captures the context is held to the same places. A JSX element that carries the context in its props (or a child's) stands only as a JSX child of an intrinsic element, a fragment or a React component, or as the returned value of a route callback or of a component the module only renders (every reference to it a tag); no module reads into a React element (`.props`, a destructuring, `isValidElement`, `cloneElement`, `Children`). As a first line on the shared realm (`renderer-lockdown.md`), a module never writes to a place it does not own, reads `prototype`, `__proto__` or `constructor`, reflects on what it does not own, or uses a library constructor as a plain value. The one value that carries the context out is the element a route or section callback (`ctx.bind.route(id, () => createElement(View, { ctx }))`) returns. A module's source also has no ambient declaration, written `any`, `@ts-ignore`/`@ts-expect-error`/`@ts-nocheck`, non-null `!`, `arguments`, dynamic `import()`, triple-slash reference or JSX pragma (`@jsx`, `@jsxFrag`, `@jsxImportSource`, `@jsxRuntime`: JSX would then call a function of the module's own with the props), and a cast from `unknown`, `any`, `object` or `{}` never targets a type with a function or a `request` or `daemon` member.
6. **Chunks.** In the production bundle, no static (eager) import edge reaches a module's code; the only edges from the core to a module are the loaders' dynamic imports; each module's bytes are in its own chunk.
7. **Runtime layers stay.** The production CSP (`script-src 'self'`, `connect-src 'none'`), the renderer network ban and the Trusted Types probe are unchanged by modules.

Non-vacuity fixtures for these: a module source root outside today's walk and a shipped extension the walk does not read, each holding a forbidden access, must fail; mutants that drop the bridge confinement, the module import rule, the loader rule, the source-versus-manifest equality or the chunk check, and a manifest that imports its own `index.ts`, must each fail. None of this is protection against arbitrary same-realm code (RR-112).

**OS-7's own tests and mutants.** Each test runs a clean baseline first; each mutant must change a path the test exercises.

- **Reader:** over-limit rejection runs before any descriptor or value is read wherever a count is known first (array `length`; a key count from `Reflect.ownKeys` is checked before any descriptor). `Reflect.ownKeys` itself materialises the key list before it can be counted, and a synchronous Proxy trap can block: with first-party, same-realm modules this is a limit (RR-112), not a boundary the reader claims. Null-prototype objects accepted; symbols, inherited getters, `toJSON`, accessors (never run), each throwing trap and a revoked Proxy on objects and on arrays, holes, extra array keys, repeated references, cycles and over-deep nesting refused; an array whose `length` is over its cap is refused with zero index inspections (a counting Proxy); every limit at its boundary and one over, module and command counts included; the snapshot is deep frozen and shares no object with the input; each key inspected once. Thrown values with getters, `cause`, `toJSON` and secret-looking text never reach a diagnostic or the console. Mutants: an ordinary read instead of the descriptor; no prototype check; no closed-key check; the input array kept; the allow-list read from the live manifest; a diagnostic that echoes a key.
- **Ids:** `axis.files` with `axis.files/1` and `axis.social` with `axis.social/1` register; every `CORE_IDS` entry is refused; the frame-coverage test of section 3; duplicates refused while the first stays. Mutant: the blanket contract-name reservation, which must fail the two positive cases.
- **Lifecycle:** with a deferred import and a deferred `activate`: switch off, off then on, and window close while each is pending; concurrent first uses share one import and one activation; a registration and a daemon call made by the old context after switch-off are refused with zero sends; a disposable that throws does not stop the others; a failed module switched off and on stays failed; a disabled module's loader is never called, with an enabled control whose loader is called.
- **Failure retires:** an `activate` that binds a command and subscribes to a topic and then throws synchronously, and one that opens a terminal session request and a daemon call and then rejects after an await: afterwards zero live registrations, listeners and sessions, the pending call's reply dropped, zero sends from the failed context, `failed` shown, no retry. A disposable that calls context members during cleanup is refused; one that throws does not stop the rest; retiring twice (re-entrant) runs each disposable once. An old generation's `activate` rejecting after off and on sets `failed` and retires the current generation's context, and no context is retired twice. Load and `activate` rejections with a Proxy, a thenable and a getter-bearing reason: the reason is never read (zero traps fired, no `then` called). Mutants: failure that sets `failed` without retiring (it must fail the zero-live and zero-send assertions, not only a state check); cleanup before marking dead; a disposable run twice.
- **Contributions and binding:** per kind, unknown keys, duplicates, collisions (with another module and the core) and over-limit counts refuse the whole manifest; binding an undeclared id is refused; an unbound declared route shows the failure sentence.
- **Allow-list and topics:** a pair outside the snapshot is refused with zero sends to a fake transport, paired with an allowed request that reaches it; `axis.approvals/1` and `axis.audit/1` refused in `requires`; an undeclared topic refused. Mutant: check the contract but not the method.
- **Terminal sessions:** a test module uses `ctx.terminals` without importing shell-core or touching the preload. It attaches an existing CLI run's terminal it learned from `list`, a run row and an intent, with no prior `open` and no connection name of its own, and a terminal it opened itself; a fake bridge records the order (port ready, daemon attach, data attach, session delivered). Brokering and the daemon attach are each paused across switch-off, off then on and window close, then answered late: no session is delivered, the port is closed and dropped, and no input or output flows. With the real DC-3b and DC-3c checks: with the contract served and attested, a wrong or old epoch, a retired or unserved connection and a revoked terminal are each `refused`; with the contract not served (DC-3b's served predicate fails: an absent broker attestation included) or a refusal-only broker, `open` is `not_available`. A late broker answer after the context was retired gives `closed`, no attach and no delivery, closes the port, and the connection's entry and charge are reclaimed through the real connection-closed report; with that report disabled, the reclamation assertion fails although the bridge answered `closed`. A revoke, an exit and a port close each close their session only, while another session of the same context keeps working. A module naming `attach` in `requires` is refused. Mutants: requiring a prior module-issued attach; skipping the daemon attach; no liveness check after an await; accepting an unserved broker; delivery after close.
- **Other collisions:** a second manifest declaring the exact command id of an accepted first module is refused whole, and the first keeps working. A manifest file that imports or re-exports anything but `@axis/shell-sdk` types (every import and export form), its own activation entry included, fails the graph check.
- **Intents:** priority and tie order; a disabled handler skipped; every payload rule (malformed ids, NaN, Infinity, fractional and out-of-range lines and priorities, a multi-byte path over 4096 bytes, drive and UNC paths, backslashes, dot segments, control characters, accessor and Proxy payloads, mutation after dispatch); `no_handler`, `module_disabled`, `intent_unknown` with no payload text. Mutants: the first registered handler chosen; the payload reader skipped.

### 11.1 The first module: files (OS-14a)

`packages/module-files` (`axis.files`) is a read-only file manager: a start page of the projects and their workspaces (a workspace with no id, the repository's own checkout, is not listed: the tree route opens a workspace by id), and a workspace's tree with one file's text. Its manifest declares `axis.files/1 list|read`, `axis.projects/1 list` and `axis.worktrees/1 list`; its source sends exactly those (pinned by `checkModulePackage`).

- **What it shows.** An entry by its cleaned `displayName` only; its `name` is only ever sent back, in the next path. A file's text only as one text node in one `<pre>`. A symlink as a link, with whether it points outside the project, never opened. A sensitive file as the closed state "Sensitive file: not shown." with no control and no read; the module never names the reveal parameter (a source pin and a mutant). Binary content, and text the service did not send whole, as "Not shown here" with the size. A refused call as a closed sentence by its code, never the error's text: "Files are not available on this system." when the daemon's welcome does not offer `axis.files` (the service off Linux today), "Busy: …" for the core's in-flight cap, "Not connected to the service." with no connection; a refused listing or start page offers "Try again", and a refused workspace list fails only its project's row; a path the core refuses before sending (too deep, not well formed) says "This cannot be opened from here.". A folder keeps at most 5,000 entries, then says "More entries are not loaded here." with no next page. Text the service marks `suspicious` (hidden or direction-changing characters) carries a closed note above it. The order rules live outside React (`treeState.ts`, tested with replies settled by hand): only the latest file asked for is shown, a page or read that answers after the folder changed (or the view closed) is dropped, and one next page loads at a time. A module's call has no per-call cancel yet: a stale call keeps its in-flight slot until it settles (the core's cap answers busy meanwhile).
- **Accessibility.** The page's heading is the folder's trail of display names ("Files / src / lib", one text node) and takes focus when the folder changes; the file pane is headed by the file's display name; one polite status line says a closed sentence for the page's state (never file text); each workspace's Open button is named with its branch by `aria-labelledby` (the page's own ids; no daemon string in an attribute).
- **Packaging.** A module's code is one chunk of its own (`chunks/module-<name>-<hash>.js`: its entry file is named for it), loaded only by the table's literal `import()`; the entry holds its manifest. A module package may name `react` only as a `peerDependency`, at exactly the version `apps/desktop` pins (one React for the app and its modules; the lock holds one); no other peer, and no package names react as a dependency. Module packages are the own shell's only: the Code OSS staging hook leaves well-formed `packages/module-*` directories out (any other name still meets its directory-name check), and no package imports or depends on a module.
- **Production.** The production renderer has a daemon client since OS-3.2b PR A (`renderer/data/bridge.ts`); the rail shows the module's item only while the client is connecting, ready or degraded, hides it when the daemon is down or failed (or with no client), and brings it back on ready or degraded (a degraded daemon is usable and may stay degraded), never on a reconnect attempt (no blink during the reconnect loop). A module page's calls stay inside the host's per-module pair check; the client object never reaches a module. The preload re-posts main's connect answer, port included, to the whole page, so every `message` listener in the page sees it: no new exposure, since any script in the page could call `window.axis.connect` itself (RR-112), and the bridge closes every port that is not its own. The port client caps the calls waiting at once at the welcome's `maxInFlight` when it is lower than 64 (the real daemon's is 16), so a call the daemon would refuse is a closed busy here and is never sent. The development bundle drives it on the fake daemon's recorded tree, and the Electron smoke (`apps/desktop/smoke/files.test.mjs`) walks every state in both themes, with a component that really throws and a module page following its host.

## 12. Residual

**RR-112** (registered with this note; the number was checked against main and the open branches before the push: RR-110 is DC-3b's, RR-111 the OS-3p note's). Optional modules are first-party code in the core's realm and DOM. The per-module allow-list, the context and the authoring rules are conventions checked by review and by OS-20's syntax pins, not isolation: a buggy or compromised module can change the approval surface, focus or shared prototypes, interfere with another module, or approve tier 1 to 3 challenges. Bounded by: the daemon's policy on every call, native confirmation at tier 4 and above, CSP and Trusted Types, and the OS-20 pins. Under A10 (RR-16); RR-92 is the tier-3 consequence.

## 13. Decided in this round

1. **Event topics:** `requires.topics` is in version 1 (section 7), before the first event-consuming module.
2. **Priorities:** numbers, safe integers 0 to 100, ties by table order, one handler per intent per module.
3. **Retry after `activate_failed`:** none; reload only, also across switch off and on.
