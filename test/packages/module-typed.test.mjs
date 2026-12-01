// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The module daemon rule on the type checker (scripts/lint/module-typed.mjs): every module package passes it as it is, the
// four forms the syntax rule passed are refused, a context held in any type but the two exact ones is refused, every escape
// hatch is refused, and the rule refuses a package whose Program it cannot trust (a diagnostic, an unresolved
// ModuleContext, a missing source, an untyped activate).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkModuleTyped, moduleSources } from "../../scripts/lint/module-typed.mjs";
import { GAPS, HATCHES, LEAKS, SINKS, WIDER } from "./module-typed-fixtures.mjs";
import { MODULE_PACKAGES } from "./renderer-packages.mjs";
import { ARG, BINDING, DAEMON, ELEMENT, MEMBER, OTHER, PARAM, PLACE, PROP, RET, runSet, TYPE, VAR } from "./module-typed-messages.mjs";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const SRC = join(REPO, "packages/module-files/src");
const AT = "packages/module-files/src/";

test("every module package passes the typed rule as it is (the files module's sources unchanged)", () => {
  assert.ok(MODULE_PACKAGES.size > 0);
  for (const p of MODULE_PACKAGES) assert.deepEqual(checkModuleTyped(REPO, p), [], p);
  assert.ok(moduleSources(REPO, "module-files").length >= 6, "the Program holds the module's src");
  assert.ok(moduleSources(REPO, "module-files").every((f) => f.startsWith(SRC)), "and src only: tests may use fakes");
});

test("the four forms the syntax rule passed are refused", () => {
  assert.deepEqual(runSet(GAPS), {
    "gap-const-key.ts": ["4: a computed key in a module", `4: ${DAEMON}`, `4: ${MEMBER}`],
    "gap-template-key.ts": ["3: a computed key in a module", `3: ${DAEMON}`, `3: ${MEMBER}`],
    "gap-daemon-key.ts": ["4: a computed key in a module", `4: ${PLACE} (ElementAccessExpression)`],
    "gap-alias.ts": [`3: ${VAR}`, "3: a computed key in a module", `3: ${DAEMON}`, `3: ${PLACE} (ElementAccessExpression)`, `4: ${DAEMON}`],
  });
});

test("a context in a constrained generic, a mapped type, an intersection, a ReturnType, a class field, [ctx] or {ctx} is refused: two exact types only", () => {
  assert.deepEqual(runSet(WIDER), {
    "ok-extends.ts": [`2: ${TYPE}`, `2: ${PARAM}`, `3: ${OTHER}`, `5: ${ARG}`],
    "ok-pick.ts": [],
    "ok-mapped.ts": [`2: ${TYPE}`, `4: ${VAR}`, `4: ${PLACE} (VariableDeclaration)`, `5: ${OTHER}`],
    "ok-intersection.ts": [`2: ${PARAM}`, `3: ${OTHER}`],
    "ok-union.ts": [],
    "ok-return-type.ts": [`2: ${RET}`, `2: ${PLACE} (ArrowFunction)`, `4: ${VAR}`, `4: ${PLACE} (VariableDeclaration)`],
    "ok-class.ts": [`2: ${TYPE}`, `3: ${RET}`, `5: ${OTHER}`, `8: ${RET}`, `8: ${OTHER}`],
    "ok-array.ts": [`3: ${VAR}`, `3: ${OTHER}`, `3: ${ELEMENT}`, `4: ${OTHER}`],
    "ok-object.ts": [`3: ${VAR}`, `3: ${OTHER}`, `3: ${PROP}`, `4: ${VAR}`, `4: ${BINDING}`, `4: ${PLACE} (VariableDeclaration)`, `5: ${OTHER}`],
  });
});

test("each container misused once is refused, a library container (Map) included", () => {
  assert.deepEqual(runSet(LEAKS), {
    "leak-extends.ts": [`2: ${TYPE}`, `2: ${PARAM}`, "3: a computed key in a module", `3: ${OTHER}`],
    "leak-generic.ts": [`5: ${ARG}`],
    "leak-pick.ts": [`2: ${PLACE} (ElementAccessExpression)`],
    "leak-mapped.ts": [`2: ${TYPE}`, `4: ${VAR}`, `4: ${PLACE} (VariableDeclaration)`, `5: ${OTHER}`],
    "leak-intersection.ts": [`2: ${PARAM}`, "3: a computed key in a module", `3: ${OTHER}`],
    "leak-union.ts": ["3: a computed key in a module", `3: ${PLACE} (ElementAccessExpression)`],
    "leak-return-type.ts": [`3: ${RET}`, `3: ${PLACE} (ArrowFunction)`, `4: ${OTHER}`],
    "leak-class.ts": [`2: ${TYPE}`, `3: ${RET}`, "5: a computed key in a module", `5: ${DAEMON}`, `5: ${MEMBER}`, `5: ${OTHER}`, `8: ${OTHER}`],
    "leak-array.ts": [`3: ${OTHER}`, `3: ${ELEMENT}`],
    "leak-object.ts": [`3: ${OTHER}`, `3: ${PROP}`, `4: ${VAR}`, `4: ${BINDING}`, `4: ${PLACE} (VariableDeclaration)`, `5: ${DAEMON}`],
    "leak-map-held.ts": [`3: ${VAR}`, `3: ${OTHER}`, `3: ${ELEMENT}`, `4: ${OTHER}`],
    "leak-map.ts": [`3: ${VAR}`, `3: ${OTHER}`, `3: ${ELEMENT}`, `4: ${OTHER}`],
    "leak-method.ts": [`2: ${PARAM}`, `3: ${OTHER}`, `3: ${ARG}`],
    "leak-deep.ts": [`3: ${OTHER}`, `3: ${ELEMENT}`],
    "leak-record.ts": [`2: ${PARAM}`, `3: ${OTHER}`],
    "leak-partial.ts": [`2: ${PARAM}`, `3: ${OTHER}`],
    "leak-giver.ts": [`3: ${PARAM}`, `3: ${OTHER}`, `3: ${ARG}`, `4: ${OTHER}`],
    "leak-rest.ts": [`5: ${ARG}`],
    "leak-shorthand.ts": [`2: ${RET}`, `3: ${VAR}`, `3: ${OTHER}`, `3: ${PROP}`, `4: ${OTHER}`],
    "leak-callback.ts": [`2: ${PARAM}`, `3: ${OTHER}`, `3: ${ARG}`],
    "leak-props.tsx": [`6: ${OTHER}`, `6: ${PROP}`],
    "leak-narrowed.ts": [`2: ${PARAM}`, `3: ${OTHER}`],
  });
});

test("every escape hatch is refused in a module's source", () => {
  assert.deepEqual(runSet(HATCHES), {
    "hatch-ts-ignore.ts": ["1: a @ts-ignore directive"],
    "hatch-ts-expect-error.ts": ["1: a @ts-expect-error directive"],
    "hatch-ts-nocheck.ts": ["1: a @ts-nocheck directive"],
    "hatch-any.ts": ["1: an explicit any"],
    "hatch-as.ts": [`2: ${PLACE} (AsExpression)`],
    "hatch-angle.ts": [`2: ${PLACE} (TypeAssertionExpression)`],
    "hatch-satisfies.ts": [`2: ${RET}`, "2: a cast to a type that holds the daemon", `2: ${PLACE} (ArrowFunction)`, `2: ${PLACE} (SatisfiesExpression)`],
    "hatch-non-null.ts": ["2: a non-null assertion (!)", `2: ${PLACE} (NonNullExpression)`],
    "hatch-import.ts": ["1: a dynamic import() in a module's source"],
    "hatch-arguments.ts": [`2: ${RET}`, `3: ${OTHER}`, `3: ${ELEMENT}`, "3: arguments used in a module"],
    "hatch-values.ts": [`2: ${ARG}`],
    "hatch-entries.ts": [`2: ${DAEMON}`, `2: ${MEMBER}`],
    "hatch-assign.ts": [`2: ${RET}`, `2: ${PLACE} (ArrowFunction)`, `2: ${ARG}`],
    "hatch-descriptor.ts": ["2: getOwnPropertyDescriptor in a module", `2: ${ARG}`],
    "hatch-descriptors.ts": ["2: getOwnPropertyDescriptors in a module", `2: ${ARG}`],
    "hatch-from-entries.ts": [`2: ${RET}`, `2: ${OTHER}`, `2: ${DAEMON}`, `2: ${MEMBER}`],
    "hatch-keys.ts": [`2: ${ARG}`],
    "hatch-spread.ts": [`2: ${RET}`, `2: ${OTHER}`, `2: ${PLACE} (SpreadAssignment)`],
    "hatch-spread-array.ts": [`2: ${RET}`, `2: ${OTHER}`, `2: ${ELEMENT}`],
    "hatch-stringify.ts": [`2: ${ARG}`],
    "hatch-daemon-value.ts": [`2: ${DAEMON}`, `2: ${MEMBER}`],
  });
});

test("a React hook's dependency array takes the context by name; a route callback's object, state, a hook of the module's own and a plain array do not", () => {
  assert.deepEqual(runSet(SINKS), {
    "sink-deps.ts": [],
    "sink-route.ts": [`3: ${OTHER}`, `3: ${PROP}`],
    "sink-state.ts": [`4: ${ARG}`],
    "sink-own-hook.ts": [`5: ${OTHER}`, `5: ${ELEMENT}`],
    "sink-array-not-deps.ts": [`3: ${OTHER}`, `3: ${ELEMENT}`],
  });
});

test("fail closed: any diagnostic refuses the package before the rules run (the cast-free alias does not type-check)", () => {
  const v = checkModuleTyped(REPO, "module-files", new Map([[join(SRC, "raw.ts"), 'import type { ModuleContext } from "@axis/shell-sdk";\nexport const f = (ctx: ModuleContext) => ctx["dae" + "mon"].request("axis.git/1", "push", {});\n']]));
  assert.equal(v.length, 1, v.join("\n"));
  assert.match(v[0], /^packages\/module-files\/src\/raw\.ts:2: diagnostic TS7053: /);
});

test("the package's own tsconfig cannot loosen strict, and a bad option refuses the package", () => {
  const cfg = join(REPO, "packages/module-files/tsconfig.json");
  const base = JSON.parse(readFileSync(cfg, "utf8"));
  const loose = JSON.stringify({ ...base, compilerOptions: { ...base.compilerOptions, strict: false, noImplicitAny: false } });
  const v = checkModuleTyped(REPO, "module-files", new Map([[cfg, loose], [join(SRC, "loose.ts"), "export const f = (x) => x;\n"]]));
  assert.deepEqual(v.map((x) => x.replace(/: Parameter .*/, "")), ["packages/module-files/tsconfig.json: module tsconfig sets strict", "packages/module-files/tsconfig.json: module tsconfig sets noImplicitAny", "packages/module-files/src/loose.ts:1: diagnostic TS7006"]);
  const bad = JSON.stringify({ ...base, compilerOptions: { ...base.compilerOptions, jsx: "nope" } });
  assert.ok(checkModuleTyped(REPO, "module-files", new Map([[cfg, bad]])).some((x) => /^packages\/module-files\/tsconfig\.json:1: diagnostic TS6046: /.test(x)));
  const clash = JSON.stringify({ ...base, compilerOptions: { ...base.compilerOptions, moduleResolution: "bundler" } });
  assert.deepEqual(checkModuleTyped(REPO, "module-files", new Map([[cfg, clash]])), ["packages/module-files/tsconfig.json: module tsconfig sets moduleResolution"], "the value never reaches the Program (it would be TS5095 there)");
});

test("a with statement does not type-check in a module, so the diagnostics refuse it", () => {
  const v = checkModuleTyped(REPO, "module-files", new Map([[join(SRC, "w.ts"), "export function f(o: { a: number }) {\n  with (o) { return a; }\n}\n"]]));
  assert.ok(v.length > 0 && v.every((x) => /^packages\/module-files\/src\/w\.ts:2: diagnostic TS(1101|2410): /.test(x)), v.join("\n"));
});

test("fail closed: an unresolved ModuleContext, or one whose daemon has no request, refuses the package", () => {
  const host = join(REPO, "packages/shell-sdk/src/host.ts");
  const text = readFileSync(host, "utf8");
  for (const [from, to] of [["export interface ModuleContext {", "export interface ModuleContextGone {"], ["readonly daemon: { request(", "readonly daemon: { send("]]) {
    assert.ok(text.includes(from));
    const v = checkModuleTyped(REPO, "module-files", new Map([[host, text.replace(from, to)]]));
    assert.ok(v.includes("module-files: ModuleContext from @axis/shell-sdk does not resolve to a context with a daemon"), v.join("\n"));
  }
});

test("fail closed: a source file the Program does not hold refuses the package", () => {
  const v = checkModuleTyped(REPO, "module-files", new Map([[join(SRC, "text.ts"), null]]));
  assert.ok(v.includes("packages/module-files/src/text.ts: missing from the module's Program"), v.join("\n"));
});

test("the entry's activate takes the context typed: unknown, or no activate at all, is refused", () => {
  const entry = join(SRC, "module-files.ts");
  const want = ["packages/module-files/src/module-files.ts: activate(ctx) is exported with its context typed (ModuleContext or a context-like type)"];
  assert.deepEqual(checkModuleTyped(REPO, "module-files", new Map([[entry, "export function activate(ctx: unknown): void {\n  void ctx;\n}\n"]])), want);
  assert.deepEqual(checkModuleTyped(REPO, "module-files", new Map([[entry, "export function start(): void {}\n"]])), want);
  assert.deepEqual(checkModuleTyped(REPO, "module-files", new Map([[entry, 'import type { ModuleContext } from "@axis/shell-sdk";\nexport function activate(ctx: Pick<ModuleContext, "daemon">): void {\n  if (ctx === undefined) return;\n}\n']])), []);
});
