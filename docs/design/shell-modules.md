# Shell modules: manifest, registry, intents and switch-off (OS-7)

Status: PROPOSED (design note before code; Codex review). Ticket: OS-7 in `own-shell-plan.md`. Decides the module contract that ADR 0011 Decision 3 ("The module contract") sketches, so that `axis.files`, `axis.changes`, `axis.terminal`, `axis.diff` and `axis.code` (and later a non-code module such as `axis.social`) can be built against one fixed surface.

## 1. Scope

In scope: the manifest format (version 1) and how the shell reads it; the module registry; lazy loading; the activation context; intents; the per-module daemon allow-list in the client; switching modules off; collision rules with the core; the closed diagnostic vocabulary; the lint and bundle rules OS-7 adds (with OS-20 part 2); tests and mutants.

Not in scope: any module's own UI (OS-13 onward); project kinds (ADR 0011 open question 1); third-party extensions, which stay ADR 0008 plugins in sandboxed views and are never modules; the settings store itself (OS-4, main).

**What a module is, for security.** A module is first-party code shipped in the trusted renderer bundle. The module system is a structure for that code, not a sandbox: a module runs with the renderer's authority. The per-module daemon allow-list (section 6) is a convenience and a lint target; **the daemon's policy stays the only authority** on every call. Nothing here changes tier semantics: native confirmation exists only at tier 4 and above (`packages/challenge/src/manager.ts:114`, `packages/daemon-host/src/gate/approvals.ts:251`); approval cards are core-shell components, and a module can neither contribute nor imitate one (section 5).

## 2. The manifest (version 1)

```ts
interface ModuleManifest {
  readonly manifestVersion: 1;
  readonly id: string;                 // section 2.1
  readonly version: string;            // the module's own version, semver "MAJOR.MINOR.PATCH", shown nowhere
  readonly title: string;              // fixed English text, through localize(`module.${id}.title`, title)
  readonly requires: {
    readonly contracts: Readonly<Record<string, readonly string[]>>; // "axis.review/1" -> ["diff", "content"]
  };
  readonly contributes: {
    readonly navItems?: readonly NavItem[];
    readonly routes?: readonly Route[];
    readonly workspaceTabs?: readonly WorkspaceTab[];
    readonly projectHomeSections?: readonly Section[];
    readonly commands?: readonly CommandContribution[];
    readonly settings?: readonly SettingContribution[];
    readonly intents?: readonly IntentHandler[];   // section 7
  };
}
```

The manifest lives in its own small file of the module package (`manifest.ts`), separate from the code (`index.ts`, which exports `activate`). The shell needs every manifest at start, to draw nav items and route intents, without loading any module's code.

### 2.1 Ids and collisions

- `id` matches `^axis\.[a-z][a-z0-9-]{0,30}$` (for example `axis.changes`). It is a stable internal id and is never shown.
- **Reserved ids.** A module id may not be any id the core uses: `axis.core`, `axis.shell`, `axis.home`, `axis.palette`, `axis.go`, `axis.approvals`, `axis.settings`, `axis.audit`, `axis.tasks`, `axis.messages`, `axis.pages`, `axis.agents`, `axis.workspaces`, `axis.projects`, `axis.notifications`, and any id equal to a contract name in `@axis/protocol` without its `/n` version. The list is one exported constant (`CORE_IDS` in `@axis/shell-sdk`), pinned by a test against the frame's command ids and route ids, so a new core id that is not added fails the test.
- **Duplicates.** Two manifests with the same id: the second is refused (`id_duplicate`), the first keeps working.
- **Contribution ids are namespaced by the module id.** A command id is `<moduleId>.<name>`, a route path is `/m/<name>/...` where `<name>` is the module id after `axis.`, a setting key is `<moduleId>.<name>`, a nav item and a workspace tab take the module id. So a module can never shadow a core command (`axis.palette.open`, `axis.go.*`), route or setting. Keybindings go through the existing `CommandRegistry`, which already refuses the same gesture in the same scope on the user's platform (OS-6 N1).

### 2.2 Limits

At most 16 modules; per manifest at most 8 contracts with 16 methods each, 4 nav items, 16 routes, 8 workspace tabs, 8 project home sections, 64 commands, 32 settings and 8 intent handlers; strings at most 128 code units, `title` at most 48. A manifest over a limit is refused whole (`manifest_shape`).

## 3. Reading a manifest: one snapshot, never the live object

The registry treats a manifest as untrusted input, even though modules are first party: a module's manifest file is ordinary code that may have bugs, and a defensive reader costs little. It reads the value **once**, into a fresh, deeply frozen snapshot, and from then on uses only the snapshot.

1. The value must be a plain object (`Object.prototype` or a `null` prototype) or a plain array where an array is expected (`Array.prototype`); anything else is refused.
2. Keys are listed once with `Reflect.ownKeys`. Every key must be a string from the closed key set of that position (symbols and unknown keys are refused, so a misspelt key is not silently ignored).
3. Each value is read through `Object.getOwnPropertyDescriptor`. An accessor (a getter or setter) is refused; a getter is never run. Only `value` descriptors are read.
4. Arrays: `length` is read from its own data descriptor; each index `0..length-1` must be an own data property; holes and extra keys are refused.
5. Every step runs inside one `try`: a throwing Proxy trap (`ownKeys`, `getOwnPropertyDescriptor`, `getPrototypeOf`) or any other exception refuses the manifest (`manifest_unreadable`). A Proxy whose traps answer consistently is read like an object; what its traps answered once is what the snapshot holds.
6. Values are checked by type and pattern, then copied into new frozen objects and arrays. The snapshot shares nothing with the input.

**Diagnostics never echo the input.** A refusal carries one code from section 9 and the module's position in the module table (an index), never a field name, key or value from the manifest. The developer console gets the same code and index.

**Registration uses the snapshot.** `register(entry)` snapshots `entry.manifest` and stores only the snapshot. A later change to the original object (a new contract added to `requires`, a getter installed, an array pushed) changes nothing: the allow-list, contributions and intents all come from the snapshot. Tests: a changing getter (refused, never run), a throwing getter (refused), a Proxy `ownKeys` trap that throws (refused), a Proxy that answers differently on a second call (only the first answer is used: the snapshot is taken once), and a mutation after registration (no effect on `requires` or on intent routing).

## 4. The module table and lazy loading

The **app entry** (`apps/desktop/renderer/modules.ts`) is the only place that knows the modules. It lists, for each module, its manifest (a static import of the small manifest file) and a loader:

```ts
export const MODULES: readonly ModuleEntry[] = [
  { manifest: changesManifest, load: () => import("@axis/module-changes") },
  ...
];
```

- The **core** (`@axis/shell-core`, `@axis/ui`, the frame in `apps/desktop/renderer/frame`, `App.tsx`) imports no module package and no module manifest. Only `modules.ts` may, and only a module's `manifest` file statically and its `index` through `import()` in a `load` function (lint rule, section 8).
- `load` is called at most once per module per window, the first time one of its contributions is used (a nav item opened, a route visited, an intent routed to it, a command run). Until then the module's code is not fetched.
- `load` must resolve to a module namespace whose own data property `activate` is a function; otherwise `load_failed`. `activate(ctx)` is called once; a throw or a rejected promise is `activate_failed`. Both leave the module **failed** for the life of the window: its contributions show one fixed sentence ("This part of the app could not start. Reload the window to try again."), and nothing retries in a loop.
- The production build puts each module in its own chunk; OS-20 part 2's bundle-graph check proves the core chunk reaches none of them.

## 5. The activation context

`activate(ctx)` receives, and a module may use, only:

| `ctx` member | What it is |
|---|---|
| `ctx.daemon` | A daemon client limited to the snapshot's `requires.contracts` (section 6) |
| `ctx.router` | Navigation to the module's own routes and to core routes by their id, never by a path string the module builds |
| `ctx.intents` | `dispatch(intent, payload)` to other modules (section 7) |
| `ctx.commands` | Registration of the commands its manifest declared, nothing else |
| `ctx.settings` | Read and change-events of its own declared settings |
| `ctx.ui` | The `@axis/ui` primitives and the localisation function |
| `ctx.disposables` | A store disposed when the module is switched off or the window closes |

### What a module never gets

No raw daemon client, no `request`/`call` of its own, no preload or message port (the OS-20 rule R1 covers module files too), no approvals contract (`axis.approvals/1` is refused in `requires`: approval cards and their resolve are core-only), no audit contract, no access to another module's context, and no way to render into core regions (the top bar, the rail outside its nav item, notifications, the approval surface). A module that needs to tell the user something urgent raises it through its own route's state, not a core notice.

## 6. The per-module daemon allow-list

- `requires.contracts` names each contract with its version and the methods the module calls: `{ "axis.review/1": ["diff", "content"] }`. Each contract must be one `@axis/protocol` defines and each method one that contract has (`contract_unknown`); `axis.approvals/1` and `axis.audit/1` are refused (`contract_not_allowed`, section 5).
- `ctx.daemon.request(contract, method, params)` refuses a pair outside the snapshot's list **before anything is sent**, with `contract_not_allowed`. The daemon still checks every call against its own policy; this list only keeps a module's surface explicit and reviewable.
- The daemon-call rule (`scripts/lint/daemon-call-rule.mjs`) is extended to module packages: their `ctx.daemon.request` calls must be literal pairs, and the set of pairs found in a module's source must equal its manifest's list (a test reads both), so the manifest cannot claim less than the code calls, nor more than it uses.
- Replies go through the same shell-core readers; a module gets read data, never a raw reply. Errors reach it as closed codes only.

## 7. Intents

The intent set is closed in version 1:

| Intent | Payload |
|---|---|
| `openFile` | `{ workspaceId, path, line? }`: a workspace id, a worktree-relative path (no `..`, no leading `/`, at most 4096 bytes), a line from 1 |
| `openDiff` | `{ workspaceId, fileId? }` |
| `openTerminal` | `{ workspaceId, terminalId? }` |

- A module declares handlers in its manifest: `{ intent: "openFile", priority: 0..100 }`. With `axis.code` enabled, `openFile` lands in the IDE view (priority 50); without it, in the files viewer (priority 10).
- `dispatch` reads the payload with a strict reader (own data properties, closed keys, the patterns above). A bad payload is `intent_invalid` and reaches no handler.
- The handler is the enabled module with the highest priority for that intent; a tie goes to the module listed first in the module table, so routing is deterministic. Dispatch loads that module if needed (section 4), then calls the handler it registered in `activate`.
- No enabled handler: `no_handler`. A module that is switched off is never chosen; if every handler is switched off, `module_disabled`. Both show a fixed sentence; the payload is never echoed.
- An unknown intent name is `intent_unknown`.

## 8. Switching modules off

- Each module has one setting, `modules.<id>.enabled` (boolean, default `true`, application scope), read from main's settings store once OS-4 lands; until then from the built-in default only. Only the core writes it, from the settings page.
- **A disabled module's code is never loaded:** its `load` is not called, so its chunk is not fetched. Its nav items, routes, workspace tabs, project home sections and commands are not shown or registered; a link to one of its routes shows the core's "This part of the app is switched off" state with a Settings action; its intents are refused (section 7).
- Switching a loaded module off disposes `ctx.disposables`, unregisters its commands and intent handlers and closes its routes at once. The code stays in memory until the window reloads (a loaded chunk cannot be unloaded); the settings page says "Reload to free memory". Switching it back on in the same window reuses the loaded code and calls `activate` again with a new context.
- With every optional module switched off, the core scenarios pass (ADR 0011 C2′).

**Lint and bundle rules (OS-7 with OS-20 part 2).** The core imports no module package or module manifest; only `apps/desktop/renderer/modules.ts` does, as described in section 4. A module imports only `@axis/shell-sdk`, `@axis/ui`, `@axis/ui-editor`, `@axis/protocol` types and its own files, never another module and never `@axis/shell-core`'s daemon layer. The production bundle has one chunk per module, and the core chunk reaches none.

## 9. Diagnostic vocabulary (closed)

`manifest_unreadable` (an accessor, a throwing trap, a non-plain value), `manifest_shape` (a missing, unknown or wrong-typed field, a limit), `version_unsupported` (`manifestVersion` is not 1), `id_invalid`, `id_reserved`, `id_duplicate`, `contract_unknown`, `contract_not_allowed`, `contribution_invalid` (a contribution id outside the module's namespace), `contribution_collision` (a gesture or id another module or the core already holds), `load_failed`, `activate_failed`, `intent_unknown`, `intent_invalid`, `no_handler`, `module_disabled`. Each has one fixed sentence through `localize`. None carries text from the manifest, the module, the payload or the daemon.

## 10. Tests and mutants

- Manifest reader: one test per refusal rule, plus the snapshot tests of section 3 (changing getter, throwing getter, Proxy `ownKeys` throwing, a Proxy answering differently twice, mutation after registration). Mutants: read through a getter; skip the prototype check; accept an unknown key; keep a reference to the input array; echo a field name in a diagnostic.
- Ids: every `CORE_IDS` entry refused; the pin that the frame's command and route ids are covered; a duplicate refused while the first stays; namespacing of each contribution kind. Mutants: drop the reserved check; compare ids case-insensitively only in one place.
- Loading: a disabled module's `load` is never called (a loader that throws if called); `load` and `activate` each at most once; `load_failed` and `activate_failed` leave the module failed with no retry. Mutants: load eagerly at start; call `load` for a disabled module.
- Allow-list: a pair outside the snapshot refused before the transport sees anything (a fake transport records calls); `axis.approvals/1` and `axis.audit/1` refused in `requires`; the source-versus-manifest equality test. Mutants: check the contract but not the method; check against the live manifest instead of the snapshot.
- Intents: priority and tie order; a disabled handler skipped; every payload rule; `no_handler`, `module_disabled`, `intent_unknown` with no payload text in the sentence. Mutants: choose the first registered handler; skip the payload reader.
- Switch-off: disposal on switch-off, commands and intents gone at once, the route shows the switched-off state, re-enable calls `activate` again.

## 11. Open questions for review

1. Should `requires` also list event topics (`axis.events/1` topics) per module, with the same refusal in `ctx`? Proposed: yes, as `requires.topics`, in this version, since `axis.changes` will want `files.changed`.
2. Priority ranges are fixed numbers in manifests; is a named order (`viewer`, `editor`) clearer? Proposed: keep numbers, document the two current values.
3. Should a module failed by `activate_failed` be retried once on the next user action rather than only after a reload? Proposed: no retry in version 1, to keep the state machine small.
