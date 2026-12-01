// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The typed module rule's page line (scripts/lint/module-typed-page.mjs): a module names only a closed list of globals, never
// holds the page's own values, and never enumerates or copies a DOM object; with literal keys only (module-typed-realm.mjs)
// it cannot reach React's internals or a prototype by a computed key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { GLOBALS, PAGE } from "../../scripts/lint/module-typed-page.mjs";
import { PAGE_NEAR, PAGE_OK } from "./module-typed-page-cases.mjs";
import { OTHER, none, runSet } from "./module-typed-messages.mjs";

test("the allowed globals, the page's types in type positions, and an own value enumerated or copied", () => {
  assert.deepEqual(runSet(PAGE_OK), none(PAGE_OK));
});

test("each page channel: a global outside the list, a page-typed value however reached, a DOM object enumerated, a computed key", () => {
  assert.deepEqual(runSet(PAGE_NEAR), {
    "pg-message.ts": ["2: addEventListener, a global a module may not name", "3: the DOM member ports used in a module", "3: a value of the page's own type MessageEvent in a module"],
    "pg-onmessage.ts": ["3: a write to a place the module does not own", "3: a shared value used as a value in a module", "3: onmessage, a global a module may not name", "4: the DOM member ports used in a module", "4: a value of the page's own type MessageEvent in a module"],
    "pg-relatives.ts": ["1: a shared value used as a value in a module", "1: top, a global a module may not name", "1: parent, a global a module may not name", "1: frames, a global a module may not name", "1: opener, a global a module may not name", "1: self, a global a module may not name", `1: ${OTHER}`],
    "pg-storage.ts": ["1: the DOM member getItem used in a module", "1: localStorage, a global a module may not name", "1: the DOM member length used in a module", "1: sessionStorage, a global a module may not name", "1: a shared value used as a value in a module", "1: indexedDB, a global a module may not name", "2: sessionStorage, a global a module may not name"],
    "pg-keys.ts": ["2: the DOM member addEventListener used in a module", "2: document, a global a module may not name"],
    "pg-fetch.ts": ["1: fetch, a global a module may not name", "1: a value of the page's own type MessageChannel in a module", "1: MessageChannel, a global a module may not name", "1: a value of the page's own type BroadcastChannel in a module", "1: BroadcastChannel, a global a module may not name", "1: structuredClone, a global a module may not name", "1: a shared value used as a value in a module", "1: queueMicrotask, a global a module may not name"],
    "pg-view.tsx": ["3: a value of the page's own type AbstractView in a module", "4: a value of the page's own type Document in a module", "4: the DOM member currentTarget used in a module", "5: a value of the page's own type Document in a module", "5: the DOM member getRootNode used in a module", "5: the DOM member currentTarget used in a module", "6: a value of the page's own type AbstractView in a module", "6: a value of the page's own type Document in a module"],
    "pg-cast.ts": ["2: the DOM member name used in a module", "2: a value of the page's own type Window in a module"],
    "pg-enumerate.ts": ["2: a DOM object enumerated or copied in a module", "3: a DOM object enumerated or copied in a module", "4: a DOM object enumerated or copied in a module", "5: a DOM object enumerated or copied in a module", "6: a DOM object enumerated or copied in a module"],
    "pg-fiber.ts": ["2: a computed key in a module", "2: a cast of a DOM value in a module"],
    "pg-proto-computed.ts": ["3: a computed key in a module"],
    "pg-destructure-computed.ts": ["2: a computed key in a module"],
    "pg-computed-name.ts": ["2: a computed key in a module", "3: a computed key in a module"],
    "pg-dom-member.ts": ["2: a value of the page's own type Document in a module", "3: the DOM member getRootNode used in a module", "4: the DOM member parentNode used in a module", "5: the DOM member target used in a module", "6: the DOM member parentElement used in a module", "7: a value of the page's own type Document in a module"],
    "pg-dom-destructure.ts": ["2: a DOM value destructured in a module", "3: a value of the page's own type Document in a module"],
    "pg-dom-cast.ts": ["2: a cast of a DOM value in a module", "3: a cast of a DOM value in a module"],
    "pg-bound-call.ts": ["2: the DOM member call used in a module", "3: bind on a function the module does not declare"],
    "pg-union.tsx": ["3: the DOM member parentElement used in a module", "4: a value of the page's own type Window in a module", "5: the DOM member parentNode used in a module", "6: the DOM member currentTarget used in a module", "7: a value of the page's own type Window in a module"],
    "pg-assign-source.ts": ["2: a DOM object enumerated or copied in a module", "3: a DOM object enumerated or copied in a module"],
    "pg-literal-proto.ts": ["2: __proto__ set in a module"],
  });
});

test("the closed lists: ECMAScript's values, the timers, the clock and AbortController; the page's own types", () => {
  assert.deepEqual([...GLOBALS].sort(), ["AbortController", "Array", "Boolean", "Date", "Error", "Infinity", "JSON", "Map", "Math", "NaN", "Number", "Object", "Promise", "RegExp", "Set", "String", "WeakMap", "WeakSet", "clearTimeout", "isFinite", "isNaN", "parseFloat", "parseInt", "performance", "setTimeout"]);
  for (const t of ["Window", "Document", "Storage", "MessagePort", "MessageChannel", "BroadcastChannel"]) assert.ok(PAGE.has(t), t);
});
