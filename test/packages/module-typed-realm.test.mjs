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
    "el-apis.tsx": ["1: React's Children used in a module", "1: React's cloneElement used in a module", "1: React's isValidElement used in a module", "3: React's isValidElement used in a module", "3: React's cloneElement used in a module", "3: React's Children used in a module"],
    "el-destructure.tsx": ["2: a React element destructured in a module"],
  });
});

test("writes to what the module owns, and ordinary uses of library constructors", () => {
  assert.deepEqual(runSet(REALM_OK), none(REALM_OK));
});

test("a write, an alias or a reflection on what the module does not own: intrinsics, globals, React's and the SDK's exports", () => {
  assert.deepEqual(runSet(REALM_NEAR), {
    "rm-proto-write.ts": ["2: a write to a place the module does not own", "2: prototype read in a module"],
    "rm-global-write.ts": ["2: a write to a place the module does not own"],
    "rm-helper-global.ts": ["2: a write to a place the module does not own", `2: ${OTHER}`],
    "rm-computed.ts": ["2: a computed key on a value the module does not own", `2: ${OTHER}`],
    "rm-define.ts": ["2: defineProperty on a value the module does not own", "2: prototype read in a module"],
    "rm-get-proto.ts": ["2: getPrototypeOf on a value the module does not own"],
    "rm-descriptor.ts": ["2: getOwnPropertyDescriptor on a value the module does not own", "2: a library constructor used as a value in a module"],
    "rm-assign.ts": ["2: assign on a value the module does not own"],
    "rm-constructor-value.ts": ["5: a library constructor used as a value in a module", "6: a library constructor used as a value in a module"],
    "rm-constructor-read.ts": ["2: constructor read in a module"],
    "rm-proto-read.ts": ["2: __proto__ read in a module", "2: __defineGetter__ read in a module"],
    "rm-delete.ts": ["2: a write to a place the module does not own", `2: ${OTHER}`],
    "rm-increment.ts": ["2: a write to a place the module does not own", `2: ${OTHER}`],
    "rm-react-write.ts": ["3: a write to a place the module does not own"],
    "rm-sdk-write.ts": ["3: a write to a place the module does not own"],
    "rm-window-member.ts": ["5: a library constructor used as a value in a module", `5: ${OTHER}`],
  });
});
