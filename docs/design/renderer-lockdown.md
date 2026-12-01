# Renderer lockdown: frozen intrinsics before any module loads

Status: design note, not built. Owner of the change: the shell renderer.

## Problem

Optional shell modules are first-party code that runs in the shell's own page and realm (`shell-modules.md`, RR-112). The
typed module rule (`scripts/lint/module-typed.mjs`) holds a module's daemon access to two exact types in five places, but a
module can still change what every other script in the page runs: the JavaScript intrinsics are shared and writable. A module
that replaces `Promise.prototype.then` sees every `then` callback in the page, the shell's own among them. Two shell paths
hand a promise's value, the shell's connected daemon client, to a `then` callback found by property lookup:

- `packages/shell-core/src/daemon/axisDaemonReconnect.ts`, where the reconnect loop takes the new client in `then`;
- `apps/desktop/renderer/data/bridge.ts`, where the bridge takes the opened port client in `then`.

A module that wrapped `then` before the next reconnect would receive that client. Its calls are scoped to the shell's
contracts, not to the module's manifest, so the module's run-time pair check (`contract_not_allowed`) does not apply.

The typed rule refuses, as a first line, any write in module source to a place the module does not own, any read of
`prototype`, `__proto__` or `constructor`, the reflective calls on what it does not own, and a library constructor used as a
plain value (`module-typed-realm.mjs`). A first line is a lint over source the repository ships. The page itself must not
allow the change.

## Decision

The renderer entry freezes the intrinsics before any module chunk can load:

- `Object`, `Function`, `Array`, `Promise`, `RegExp`, `JSON`, `Reflect`, `Map`, `Set`, `WeakMap`, `WeakSet`, `Error` (and its
  subclasses), `Symbol`, `String`, `Number`, `Boolean`, `Date`, `Math`, `Proxy`, `ArrayBuffer`, the typed arrays and
  `Iterator`: each constructor, and its `prototype`, frozen;
- the async and generator function prototypes and the iterator prototypes reached through them;
- the freeze runs in the entry module, after React and the shell's own startup code are loaded (a library that patches an
  intrinsic at load would otherwise fail) and before the module table's first dynamic import.

Freezing is the narrow form of a lockdown: it does not replace the globals or tame `Date.now` or `Math.random`. DOM
prototypes (`EventTarget`, `Node`, `HTMLElement` and the rest) are a separate decision, listed under open questions.

## Order

This change lands before the shell's daemon-call rule: a frozen page is the premise for reasoning about which code can reach
the shell's connected client. The order of the queue is the typed module rule, then the project actions through the real
main, then this change, then the shell's daemon-call rule.

## Tests

- A unit test in the renderer package: after the freeze, an assignment to `Promise.prototype.then`, a
  `defineProperty` on `Object.prototype` and a replacement of `JSON.stringify` all throw in strict mode, and each listed
  intrinsic is frozen.
- A desktop smoke on Xvfb: a dev-only module scenario that tries the same writes from a module chunk sees them throw, and the
  shell's reconnect still works after them.
- A pin that the freeze runs before the module table's first dynamic import (the entry's order).

## Open questions

- Whether to freeze the DOM prototypes as well: they are larger, and React and the shell's own code may set properties on
  them at load.
- Whether a module should run in its own realm instead (an iframe or a worker per module): a larger change, outside this
  note.
