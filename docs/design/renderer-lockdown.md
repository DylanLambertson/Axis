# Renderer lockdown: what a module shares with the shell's page

Status: design note. The trust decision, the lint and the private port delivery below are built; the freeze and per-module
isolation are not. Owner of the change: the shell renderer.

## Problem

Optional shell modules are first-party code that runs in the shell's own page and realm (`shell-modules.md`, RR-112). The
typed module rule (`scripts/lint/module-typed.mjs`) holds a module's daemon access to two exact types in five places. That
rule governs how the module's context flows. It does not govern what the page itself hands out, and a module shares the page
with the shell in three ways:

1. **The JavaScript intrinsics are shared and writable.** A module that replaces `Promise.prototype.then` sees every `then`
   callback in the page. Two shell paths hand a promise's value, the shell's connected daemon client, to a `then` callback
   found by property lookup: `packages/shell-core/src/daemon/axisDaemonReconnect.ts` (the reconnect loop) and
   `apps/desktop/renderer/data/bridge.ts` (the opened port client). The client's calls are scoped to the shell's contracts,
   not to the module's manifest, so the module's run-time pair check (`contract_not_allowed`) does not apply.
2. **The DOM prototypes are shared and writable.** The bridge calls `port.addEventListener(...)` and `port.postMessage(...)`
   on its daemon port (`bridge.ts`), so a module that wraps `MessagePort.prototype.postMessage` or
   `EventTarget.prototype.addEventListener` is called with `this` set to the shell's port.
3. **The page's channels are shared.** Before the private port delivery (below, built), the preload delivered the daemon
   port (on every connect and reconnect) and each terminal's PTY port as a window `message` event, and every window
   `message` listener received the same `ports`: a module that named `addEventListener("message", ...)` or `onmessage`
   would have received the raw daemon port, below its context and below `contract_not_allowed`, and every terminal port.
   React keeps its internals on the page's DOM nodes
   (`__reactFiber$...`): from a node, `memoizedProps` gives every component's props, the module's own route props with its
   context among them. Storage, `document` listeners (every key typed in the shell) and the window's relatives
   (`top`, `parent`, `opener`) are shared too.

## Trust decision

Until each module runs in its own realm, **only first-party modules reviewed in this repository load**. There are no
third-party or user modules. This is enforced in two places:

- at build time, the module packages (`test/packages/renderer-packages.mjs` `MODULE_PACKAGES`), the module table
  (`apps/desktop/renderer/modules.ts`) and the first-party list (`apps/desktop/renderer/modules/firstParty.ts`) must name the
  same modules (`test/packages/module-boundary.test.mjs`). A new `packages/module-*` directory fails until it is added to all
  three, which is a reviewed change;
- at run time, the registry refuses any module whose id is not in the first-party list (`registerModules(entries, allowed)`,
  `id_not_allowed`); the list is a required argument, and a caller that passes none gets every module refused. Only tests
  and the dev-only smoke pages pass another list.

The list is an explicit trust decision about which rows of the module table load. It is not a barrier against code already
in the bundle: anything bundled into the page runs with the page's authority whether or not it is registered.

The rest of this note is defence in depth for those first-party modules, not a boundary against a hostile one.

## The lint: a first line only

The typed rule adds two first lines over module source (`module-typed-realm.mjs`, `module-typed-page.mjs`). A lint covers
the source the repository ships, judged by names and types; it is not a run-time boundary.

What it refuses:

- **Globals.** A module names only a closed list of globals (`GLOBALS`): ECMAScript's own values, the timers, the clock and
  `AbortController`. Every other name the default library declares is refused: `window`, `document`, `self`,
  `globalThis`, `addEventListener`, `onmessage`, `postMessage`, `localStorage`, `top`, `parent`, `opener`, `fetch`,
  `navigator`, `location`, `MessageChannel` and the rest, so a module cannot NAME the window or the document to add a
  listener to them (`message`, `keydown`). It can still reach them from a DOM node it holds, which the next items narrow and
  the residual below covers.
- **The page's own values, by static type.** No expression may have a page type (the window, the document, storage, a
  location or history, a port or a channel, a message event, a worker): `event.view`, `el.ownerDocument`, or a cast TO one
  of them. A value whose static type is something else (a cast to an own type, `object`) is not recognised.
- **The DOM, by a closed list.** On a DOM node, a DOM or React event, an AbortController or the clock, a module uses only
  the members in `DOM_MEMBERS` (today `focus`, `abort`, `signal`, `now`), by a member read or a destructuring. A cast whose
  operand is a DOM value is refused, and so is `.call`, `.apply` or `.bind` on a function the module does not declare
  (`el.addEventListener.call(win, ...)`).
- **React's internals and computed keys.** No value whose static type is a DOM object may be enumerated or copied
  (`Object.keys`/`values`/`entries`, an object spread, `for...in`); with the cast refusal above, a DOM node cannot be
  retyped first. An element access takes a string or number literal key only, and a computed property name
  (in a literal or a destructuring, `const { ["__proto__"]: p } = o` included) a number literal only.
- **Prototypes.** No read of `prototype`, `__proto__` or `constructor` (by a member, a literal key or a destructuring), no
  `__proto__` in an object literal, and none of Object's reflective calls (`defineProperty`, `setPrototypeOf`,
  `getPrototypeOf`, the descriptors), with `Object.assign` allowed only onto an object literal. `Reflect`, `eval` and
  `Function` are refused by name (`module-rules.mjs`).
- **Writes.** A write is refused to a name the module does not declare, to a place whose chain BASE is not a name the module
  declares, and to a member a library declares as a method or with a callable type (`el.onclick`, `el.addEventListener`),
  on any base.
- **Aliases of shared values.** An allowed global, an object read from one, or a constructor the module does not declare
  may only be called, constructed, read from or tested; it never gets an own name.

What it does not do: it judges "own" by the name at the base of a chain. A value can still reach an own name through the
module's own parameters, returns and casts, and an own name typed as an own type with no library method can be written to.
Before the literal-keys rule, that was enough to reach a prototype: `new MessageChannel().port1` read by a computed
`__proto__` key, then a computed `postMessage` write, replaced `MessagePort.prototype.postMessage` (which the bridge calls on
the daemon port), and the same route replaced `Promise.prototype.then`. The rules that do not depend on ownership (the closed
globals, the page types, literal keys and number-only computed names, no prototype names) refuse the routes found by
attacking the page by name, `document.addEventListener("keydown", ..., true)` (every key typed in the shell) among them.
Attacks that start from a held node then showed that a DOM node the module holds legitimately (a ref, an event target) leads to the document, the window and React's
internals by its ordinary members (`el.ownerDocument.defaultView`, `el.getRootNode()`, a parent walk), by a cast to an own
type and `.call`, and by enumerating it after a cast (`Object.entries(el as unknown as object)` lists `__reactFiber$...`,
whose `memoizedProps` hold every component's props). The closed list of DOM members, the DOM-cast refusal and the `.call`
refusal close those routes in the lint. Each check still judges a value by its static type, and ownership by name is
open-world, so the lint is not the boundary: a held DOM node is a path to the document, the window and React's internals,
and until the freeze and per-module realms land, a route the lint misses still reaches the prototypes, and through them the
shell's port and client.

## The residual, and the structural fixes

1. **Private port delivery (built).** Main's answers (the daemon port, each terminal's port, the project actions' outcomes)
   never travel as window messages:
   - the preload's fifth function, `private()`, returns a nonce (16 random bytes, hex) on its first call and nothing on any
     later one; it sends nothing;
   - the renderer entry's FIRST import is `renderer/data/handoff.ts`, a module that imports nothing, so it is evaluated
     before React, the UI packages, the bridge and every module. As it is evaluated it takes that nonce, makes a
     `MessageChannel`, and posts `{ channel: "axis:private", nonce }` to its own window with port2. port1 never leaves
     `handoff.ts`; the entry gets an opaque frozen link, and only the entry and `bridge.ts` import the module;
   - the preload's window listener, attached before any page script runs and in the capture phase, stops every
     `axis:private` message (`stopImmediatePropagation`) before any other listener in the page sees it, then adopts the port
     once: only a trusted event, only from this window and origin, only with exactly one port, only for its nonce. It stays
     attached and ignores every later handoff;
   - on adoption the preload acknowledges on the port (`axis:private-ready`), then sends the waiting answers; every later
     answer goes on that port with its ports. Until the adoption at most 8 answers wait; the ports of any beyond are closed. A
     trusted `pagehide` closes the port and every waiting port, and nothing is delivered after it: a reload is a new document,
     a new preload and a fresh handoff, and the old port is dead. A script's synthetic `pagehide` is ignored;
   - fail closed: when the handoff cannot be made (no `private`, a nonce of the wrong shape, or a channel or window post that
     throws), the window cannot connect, for good: the daemon client is down at once with the closed `cannot_connect` status
     (no retry, and `axis.connect` is never called), and every project action is answered `unavailable` without asking main.
     When the handoff is made but the preload never acknowledges it within 5 s, a connect fails as `cannot_connect` without
     asking main (shown at once; a later attempt checks again, still without asking main). `cannot_connect` is the window's
     own reason: it is never read from a status the window is given, nor passed on from main. Neither port module has a
     window `message` listener, and the only window message they post is the handoff: there is no fallback.

   Pins (`apps/desktop/test/entry-handoff.test.mjs`, `test/entry-graph.mjs`):
   - the handoff module is the entry's first import and imports nothing, and in the built entry its code runs before React's
     and every other module of the entry's own output. A shared chunk the entry imports statically is evaluated before it
     (today one, holding `@axis/shell-sdk`'s constants, with no effect); its files are held to the graph checks below;
   - the entry's static graph, as the product is built, adds no `message` listener (nor one of a computed type, nor through
     `.call`, `.apply` or `Reflect.apply`) and names no `onmessage` at ANY depth (an IIFE, a function the entry calls at once,
     a microtask, a timer, a class static block), assigns or `defineProperty`s none of the page's members the handoff relies on
     by name (`postMessage`, `MessageChannel`, `getRandomValues`, `queueMicrotask`, `setTimeout`, `addEventListener`,
     `dispatchEvent`), starts no top-level dynamic import, holds no module package's code but a manifest, and no unreviewed
     third-party package. These are name checks: `.bind` or a destructured alias of `addEventListener`, a computed
     `"on" + "message"`, `Object.assign`/`defineProperties`/`Reflect.set` writes, and prototype patches outside the list get
     past them;
   - the two port modules' traffic is exact: the handoff's one window post and one listener on port1, the daemon port's
     listeners and post in `wrapPort`; no alias of `window`, a port or the channel, no `Reflect`, `.call`, `.apply`, `.bind`
     or string-keyed access.

   Since the preload hides the handoff in the capture phase, these pins are defence in depth, not the boundary. Also pinned:
   the preload's exact source and its behaviour (the handoff's refusals, a synthetic event of either kind ignored, the stop,
   the capture phase, the acknowledgement, the bound and `pagehide`: `test/preload-pin.test.mjs`, `test/preload-handoff.mjs`);
   and a real Electron smoke (`smoke/private-port.test.mjs`) with the real preload and the product's web preferences,
   session and CSP:
   - a hostile module-like chunk's window listeners see no port and no answer, whether the chunk loads before the connect or
     evaluates while the handoff and the answers are in flight;
   - listeners in place BEFORE the handoff is delivered (an IIFE in a static import, a listener added synchronously after
     the handoff) see nothing;
   - a script's synthetic `pagehide` changes nothing;
   - the same listeners do see a port posted on the window (the check is not vacuous);
   - a reload connects with a fresh nonce, and the old document's port is closed.

   The probe smokes run on a probe page that makes no handoff of its own (`smoke/probe-page.ts`), in temporary apps copied
   from the built smoke bundle (`smoke/probe-app.mjs`), so the smoke mutation runners' edits reach them. The probe page is
   never in the product or smoke bundle (`test/probe-page-bundle.test.mjs`), and the probes make the document's handoff
   themselves; the preload has no test branch.

   What it does not do: a module that wraps a prototype the port modules then use still sees their ports. Measured in real
   Electron, a late chunk that wrapped prototypes after the handoff captured:
   - the daemon port through `MessagePort.prototype.postMessage` (it sent its own hello and was welcomed);
   - the private port itself, through the `MessageEvent.prototype` `ports` and `data` getters (`this.currentTarget` is port1):
     one wrap and one answer give a lasting tap on every later answer, daemon and terminal ports included;
   - listeners through `EventTarget.prototype.addEventListener` (a port's `addEventListener` is EventTarget's, not
     MessagePort's), `MessagePort.prototype.start` and `close`;
   - the array iterator (`[...event.ports]`), `Object.getOwnPropertyDescriptor` and `Object.keys` (the answers' reads), and
     `crypto.getRandomValues` (the connect nonce).
   That is the freeze's job (below).
2. **The freeze (after private delivery and the project actions).** The renderer entry freezes the intrinsics and the DOM
   prototypes before any module chunk can load:
   - `Object`, `Function`, `Array`, `Promise`, `RegExp`, `JSON`, `Reflect`, `Map`, `Set`, `WeakMap`, `WeakSet`, `Error` (and its
     subclasses), `Symbol`, `String`, `Number`, `Boolean`, `Date`, `Math`, `Proxy`, `ArrayBuffer`, the typed arrays and
     `Iterator`: each constructor, and its `prototype`;
   - the async and generator function prototypes and the iterator prototypes reached through them;
   - the DOM prototypes the shell's port and listeners use, in scope: `EventTarget`, `MessagePort`, `MessageEvent`,
     `Node`, `Element`, `HTMLElement`, `Document` and `Window`'s, each `prototype` frozen;
   - the event family, so a module cannot re-point a real trusted click or key (its `target`, `isTrusted` path) or forge a
     user gesture: `Event`, `UIEvent`, `MouseEvent`, `KeyboardEvent` and `PointerEvent`'s prototypes, and
     `UserActivation` and `Navigator`'s;
   - `Crypto` and `crypto` (`getRandomValues`, `randomUUID`), so a module cannot force a nonce or key to repeat;
   - `IntersectionObserver`, `MutationObserver`, `HTMLDialogElement` and `ShadowRoot`'s prototypes (what an approval
     surface relies on to be seen, to hold focus and to notice a change made to it).
   - for the port modules (measured above): `MessageEvent.prototype` (its `data`, `ports` and `currentTarget` getters),
     `EventTarget.prototype` (`addEventListener`, `removeEventListener`, `dispatchEvent`), `MessagePort.prototype`
     (`postMessage`, `start`, `close`, the `onmessage` setter), `Array.prototype`, `Set.prototype` and the iterator
     prototypes (spread, `for...of`), `Object.getOwnPropertyDescriptor`, `Object.keys` and `Object.freeze`,
     `Promise.prototype.then`, and `Crypto.prototype.getRandomValues`.
   Where a prototype cannot be frozen without breaking a library, the core captures the getters and methods it uses at boot
   instead and calls only its captured copies.
   `window` itself cannot be frozen (`Object.freeze(window)` throws), and some of what the port modules rely on are own
   properties of `window`, not of `Window.prototype` (measured: `postMessage`, `setTimeout`, `clearTimeout`, `queueMicrotask`,
   `crypto`, `MessageChannel`, `structuredClone`). Freezing `Window.prototype` does not protect them: the core captures them at
   boot (in core closures, before any module loads) or redefines each on `window` as non-writable and non-configurable.
   The core's approval card and gate keep ALL their state in core closures, never in React state, refs or props: a module
   can walk a DOM node's `__reactFiber$...` to the props and call the handlers directly, so a handler must not trust a
   gesture object it is passed (a plain object is not a trusted gesture). And the core refuses a write (an approval, a
   project action) at run time unless the lockdown is in place.
   Order: the freeze runs in the entry module after React, React DOM and the shell's own startup code have loaded (a
   library that patches a prototype at load would otherwise throw) and before the module table's first dynamic import. The
   change lists what React DOM sets on prototypes at load and checks that those stay frozen after it, with a test that every
   listed prototype is frozen at the moment the first module chunk is imported. Freezing does not replace the globals or tame
   `Date.now` or `Math.random`.
3. **Per-module isolation (an ADR, after the freeze).** Each module in its own realm (an iframe or a worker per module,
   speaking a postMessage RPC that exposes exactly the context's surface). This retires the realm and page lint for modules
   and lifts the first-party-only decision.

Code from a string is closed at run time already: the renderer's content security policy (`script-src 'self'`, no
`unsafe-eval`, `require-trusted-types-for 'script'`, `trusted-types 'none'`) refuses `eval`, `Function` and a string handed to
`setTimeout`.

## Order

The typed module rule (with the trust decision), then the private port delivery (built), then the project actions through the
real main, then the freeze, then the per-module isolation ADR, then the shell's daemon-call rule. The daemon-call rule's premise
("only these places reach the client") holds only once the port is private and the prototypes are frozen.

Module writes (`module-writes.md`) come after the private port delivery and the freeze, and need the freeze extended to the
`Event` family, `Crypto`, `UserActivation` and `Navigator`, `IntersectionObserver`, `HTMLDialogElement`, `ShadowRoot` and
`MutationObserver` (or each getter and method the write gate uses captured at boot). `axis.changes` stays out of the module
table until then (`module-writes.md` Decision 8).

## Tests (for the freeze)

- A unit test in the renderer package: after the freeze, an assignment to `Promise.prototype.then`, a `defineProperty` on
  `Object.prototype`, a replacement of `MessagePort.prototype.postMessage` and of `JSON.stringify` all throw in strict mode,
  and each listed prototype and constructor is frozen.
- A desktop smoke on Xvfb: a dev-only module scenario that tries the same writes from a module chunk sees them throw, and the
  shell's reconnect still works after them.
- A pin that the freeze runs before the module table's first dynamic import (the entry's order).
- The lockdown PR's acceptance test (not built with the private port delivery, which does not freeze anything): a real-Electron
  smoke that repeats the captures measured above (a late chunk wrapping the `MessageEvent` getters,
  `EventTarget` and `MessagePort` methods, the iterators, `Object`'s reads and `crypto`, then waiting for one connect and one
  terminal port) after the freeze: none of them still works (no port1, no daemon or terminal port, no forged hello). Per-module
  isolation is what closes RR-112.

## Open questions

- Which further DOM prototypes the freeze covers beyond the listed ones (the full `HTMLElement` subclass tree is large, and
  React DOM may set properties on some at load).
