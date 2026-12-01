// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The typed module rule's React elements (scripts/lint/module-typed-react.mjs) and realm first line
// (scripts/lint/module-typed-realm.mjs): a JSX element that carries the context stays a returned value or a JSX child and is
// never read back; a module writes, aliases and reflects only on what it owns.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ELEMENTS_NEAR, ELEMENTS_OK, REALM_NEAR, REALM_OK, SUPPORT } from "./module-typed-realm-cases.mjs";
import { OTHER, PROP, none, runSet } from "./module-typed-messages.mjs";

test("a JSX element carrying the context: returned by a component the module only renders or a route callback, or a JSX child", () => {
  assert.deepEqual(runSet(ELEMENTS_OK, SUPPORT), none(ELEMENTS_OK));
});

test("a JSX element carrying the context read back, a child of the module's own component, returned by a function the module calls, and React's element APIs", () => {
  assert.deepEqual(runSet(ELEMENTS_NEAR, SUPPORT), {
    "el-readback.tsx": ["4: a JSX element carrying the context outside a returned value or a JSX child", "5: a member of a React element read in a module"],
    "el-own-parent.tsx": ["7: a JSX element carrying the context as a child of the module's own component"],
    "el-called.tsx": ["4: a JSX element carrying the context returned by a function the module calls", `6: ${OTHER}`, `6: ${PROP}`],
    "el-map.tsx": ["4: a JSX element carrying the context returned by a function the module calls"],
    "el-array.tsx": ["4: a JSX element carrying the context outside a returned value or a JSX child"],
    "el-spread.tsx": ["4: a JSX element carrying the context outside a returned value or a JSX child", `4: ${OTHER}`, `4: ${PROP}`],
    "el-child.tsx": ["5: a JSX element carrying the context outside a returned value or a JSX child", "8: a JSX element carrying the context outside a returned value or a JSX child"],
    "el-portal.tsx": ["3: a member of a React element read in a module"],
    "el-dom-element.tsx": ["2: the DOM member tagName used in a module"],
    "el-apis.tsx": ["1: React's Children used in a module", "1: React's cloneElement used in a module", "1: React's isValidElement used in a module", "3: React's isValidElement used in a module", "3: React's cloneElement used in a module", "3: React's Children used in a module"],
    "el-destructure.tsx": ["2: a React element destructured in a module"],
  });
});

test("writes to what the module owns, ordinary uses of shared values, and DOM reads and data writes", () => {
  assert.deepEqual(runSet(REALM_OK), none(REALM_OK));
});

test("a write, an alias or a reflection on what the module does not own: intrinsics, globals, the DOM, React's and the SDK's exports, and a library method on any base", () => {
  assert.deepEqual(runSet(REALM_NEAR), {
    "rm-proto-write.ts": ["2: a write to a place the module does not own", "2: a shared value used as a value in a module", "2: prototype read in a module"],
    "rm-global-write.ts": ["2: a write to a place the module does not own", "2: a shared value used as a value in a module"],
    "rm-helper-global.ts": ["2: a write to a place the module does not own", "2: a shared value used as a value in a module", "2: globalThis, a global a module may not name", `2: ${OTHER}`],
    "rm-computed.ts": ["2: a computed key in a module", "2: a cast of a DOM value in a module", "2: a shared value used as a value in a module", "2: window, a global a module may not name", `2: ${OTHER}`],
    "rm-define.ts": ["2: defineProperty in a module", "2: prototype read in a module"],
    "rm-get-proto.ts": ["2: getPrototypeOf in a module"],
    "rm-descriptor.ts": ["2: getOwnPropertyDescriptor in a module", "2: a shared value used as a value in a module"],
    "rm-assign.ts": ["2: assign in a module", "2: a shared value used as a value in a module"],
    "rm-constructor-value.ts": ["5: a shared value used as a value in a module", "6: a shared value used as a value in a module", "7: a shared value used as a value in a module"],
    "rm-constructor-read.ts": ["2: constructor read in a module"],
    "rm-proto-read.ts": ["2: __proto__ read in a module", "2: __defineGetter__ read in a module"],
    "rm-delete.ts": ["2: a write to a place the module does not own", "2: a shared value used as a value in a module", "2: globalThis, a global a module may not name", `2: ${OTHER}`],
    "rm-increment.ts": ["2: a write to a place the module does not own", "2: a cast of a DOM value in a module", "2: a shared value used as a value in a module", "2: window, a global a module may not name", `2: ${OTHER}`],
    "rm-react-write.ts": ["3: a write to a place the module does not own"],
    "rm-sdk-write.ts": ["3: a write to a place the module does not own", "3: a shared value used as a value in a module"],
    "rm-sdk-class.ts": ["6: a shared value used as a value in a module"],
    "rm-alias.ts": ["2: a shared value used as a value in a module", "3: a write to a library's method in a module", "4: a shared value used as a value in a module"],
    "rm-own-return.ts": ["2: a shared value used as a value in a module", "5: a write to a library's method in a module"],
    "rm-reflect-own.ts": ["3: setPrototypeOf in a module", "4: assign in a module", "5: defineProperty used in a module other than as a call", "6: getPrototypeOf in a module"],
    "rm-destructure-proto.ts": ["2: prototype read in a module", "2: a shared value used as a value in a module"],
    "rm-global-name.ts": ["2: a write to a place the module does not own", "2: a shared value used as a value in a module", "2: onclick, a global a module may not name"],
    "rm-dom-write.ts": ["2: a write to a place the module does not own", "2: a shared value used as a value in a module", "2: the DOM member addEventListener used in a module", "2: the DOM member body used in a module", "2: document, a global a module may not name", "3: a cast of a DOM value in a module", "3: the DOM member querySelector used in a module", "3: document, a global a module may not name", "4: a write to a library's method in a module", "4: the DOM member addEventListener used in a module", "5: a write to a library's method in a module", "5: the DOM member onclick used in a module", "6: a write to a library's method in a module", "6: the DOM member onclick used in a module", "6: a cast of a DOM value in a module", "6: the DOM member target used in a module", "7: a computed key in a module", "7: a cast of a DOM value in a module"],
    "rm-pattern.ts": ["2: a write to a library's method in a module", "2: the DOM member onclick used in a module", "3: a write to a library's method in a module", "3: the DOM member onclick used in a module", "4: a write to a library's method in a module", "4: the DOM member onclick used in a module", "5: a write to a library's method in a module", "5: a cast of a DOM value in a module", "6: a write to a library's method in a module", "6: the DOM member onclick used in a module"],
    "rm-dom-alias.ts": ["2: a shared value used as a value in a module", "2: the DOM member body used in a module", "2: document, a global a module may not name", "3: a shared value used as a value in a module", "3: the DOM member activeElement used in a module", "3: document, a global a module may not name", "4: a value of the page's own type Document in a module", "4: Proxy, a global a module may not name", "4: a shared value used as a value in a module", "4: document, a global a module may not name", "5: a shared value used as a value in a module", "5: globalThis, a global a module may not name", `5: ${OTHER}`, "6: a value of the page's own type Document in a module"],
    "rm-port.ts": ["2: a shared value used as a value in a module", "2: the DOM member postMessage used in a module", "2: prototype read in a module", "2: a value of the page's own type MessagePort in a module", "2: MessagePort, a global a module may not name"],
    "rm-window-member.ts": ["5: a shared value used as a value in a module", "5: the DOM member Promise used in a module", "5: window, a global a module may not name", `5: ${OTHER}`],
  });
});
