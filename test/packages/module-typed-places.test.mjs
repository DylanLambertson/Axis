// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The typed module rule's places (scripts/lint/module-typed-exact.mjs): the positions an open-world rule would allow are
// refused but for the files module's own forms; a holder under each other syntax kind is refused; binding patterns, leaks,
// ambient declarations and the cast rule; files the checker would misread (a declaration file, node_modules, a symbolic link
// in src); a package tsconfig that sets anything the build does not. COMPLETENESS: every syntax kind TypeScript has is decided by the rule, refused
// with a fixture here, or listed below as never having a value child, and that list is checked against every source file in
// the repository, so a TypeScript upgrade or a construct nobody considered fails this test instead of passing silently.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript6";
import { checkModuleTyped } from "../../scripts/lint/module-typed.mjs";
import { DECIDED, kindName } from "../../scripts/lint/module-typed-exact.mjs";
import { PACKAGE_ALLOWED, fixedOptions } from "../../scripts/lint/module-typed-options.mjs";
import { KIND_FIXTURES, KIND_SUPPORT, OPEN_WORLD, PATTERNS, ESCAPES, WIDENING } from "./module-typed-cases.mjs";
import { AMBIENT, ARG, AT, BINDING, CAST, DAEMON, ELEMENT, MEMBER, OTHER, PARAM, PLACE, PROP, REPO, RET, runSet, SRC, TYPE, VAR } from "./module-typed-messages.mjs";

const K = ts.SyntaxKind;
const kindFile = (k) => `kind-${k}.${k.startsWith("Jsx") ? "tsx" : "ts"}`;
const DIAGNOSED = new Set(["PostfixUnaryExpression", "WithStatement", "EnumMember", "ComputedPropertyName"]);
const run = (set) => runSet(set, KIND_SUPPORT);

test("the positions an open-world rule would allow: refused, but for the files module's props forms and JSX", () => {
  assert.deepEqual(run(OPEN_WORLD), {
    "p-member-call.ts": [`2: ${MEMBER}`],
    "p-element.ts": [`2: ${PARAM}`, `3: ${OTHER}`],
    "p-own-function.ts": [`2: ${TYPE}`, `2: ${PARAM}`, `3: ${OTHER}`, `5: ${ARG}`],
    "p-own-class.ts": [`2: ${TYPE}`, `3: ${RET}`, `5: ${OTHER}`, `8: ${OTHER}`],
    "p-jsx.tsx": [],
    "p-initial.ts": [`3: ${VAR}`, `3: ${PLACE} (VariableDeclaration)`, `4: ${VAR}`, `4: ${PLACE} (VariableDeclaration)`, `5: ${PLACE} (ExpressionStatement)`, `5: ${PLACE} (BinaryExpression)`, `6: ${PLACE} (ExpressionStatement)`, `6: ${PLACE} (BinaryExpression)`, `7: ${VAR}`, `8: ${PLACE} (ExpressionStatement)`, `8: ${PLACE} (BinaryExpression)`, `8: ${OTHER}`, `9: ${MEMBER}`, `11: ${TYPE}`, `12: ${VAR}`, `14: ${PLACE} (ExpressionStatement)`, `14: ${PLACE} (BinaryExpression)`, `14: ${OTHER}`],
    "p-literal.ts": [`3: ${VAR}`, `3: ${OTHER}`, `3: ${PROP}`, `3: ${ELEMENT}`, `4: ${MEMBER}`, `4: ${OTHER}`],
    "p-return.ts": [`2: ${RET}`, `3: ${PLACE} (ReturnStatement)`, `5: ${RET}`, `5: ${PLACE} (ArrowFunction)`],
    "p-inspect.ts": [`3: ${PLACE} (IfStatement)`, `6: ${PLACE} (DoStatement)`, `7: ${PLACE} (ForStatement)`, `8: ${PLACE} (ExpressionStatement)`, `9: ${PLACE} (VoidExpression)`, `9: ${PLACE} (BinaryExpression)`, `11: ${PLACE} (ConditionalExpression)`],
    "p-transparent.ts": [`3: ${PARAM}`, `4: ${VAR}`, `4: ${PLACE} (VariableDeclaration)`, `4: ${PLACE} (BinaryExpression)`, `5: ${VAR}`, `5: ${PLACE} (VariableDeclaration)`, `5: ${PLACE} (ConditionalExpression)`, `6: ${VAR}`, `6: ${PLACE} (VariableDeclaration)`, `6: ${OTHER}`, `7: ${VAR}`, `7: ${PLACE} (VariableDeclaration)`, `7: ${PLACE} (BinaryExpression)`, `8: ${MEMBER}`],
    "p-props.tsx": [`3: ${MEMBER}`],
    "p-props-two.tsx": [`3: ${MEMBER}`],
    "p-use-state.tsx": [`3: ${TYPE}`, `4: ${RET}`, `6: ${RET}`, `7: ${VAR}`, `7: ${BINDING}`, `7: ${OTHER}`, `8: ${OTHER}`, `9: ${OTHER}`],
  });
});

test("a holder under each refused syntax kind is refused (or a diagnostic refuses it)", () => {
  const plain = Object.fromEntries(Object.entries(KIND_FIXTURES).filter(([k]) => !DIAGNOSED.has(k)).map(([k, t]) => [kindFile(k), t]));
  assert.deepEqual(run(plain), {
    "kind-Decorator.ts": [`2: ${PLACE} (VoidExpression)`, `3: ${OTHER}`],
    "kind-TaggedTemplateExpression.ts": [`2: ${RET}`, `3: ${RET}`, `3: ${PLACE} (ArrowFunction)`, `4: ${PLACE} (ReturnStatement)`, `4: ${OTHER}`],
    "kind-TypeAssertionExpression.ts": [`2: ${PLACE} (TypeAssertionExpression)`],
    "kind-AsExpression.ts": [`2: ${PLACE} (AsExpression)`],
    "kind-SatisfiesExpression.ts": [`2: ${RET}`, "2: a cast to a type that holds the daemon", `2: ${PLACE} (ArrowFunction)`, `2: ${PLACE} (SatisfiesExpression)`],
    "kind-NonNullExpression.ts": ["2: a non-null assertion (!)", `2: ${MEMBER}`, `2: ${PLACE} (NonNullExpression)`],
    "kind-DeleteExpression.ts": [`2: ${PARAM}`, `3: ${PLACE} (DeleteExpression)`, `3: ${OTHER}`],
    "kind-TemplateSpan.ts": [`2: ${PLACE} (TemplateSpan)`],
    "kind-YieldExpression.ts": [`2: ${RET}`, `3: ${PLACE} (YieldExpression)`],
    "kind-SpreadElement.ts": [`2: ${RET}`, `2: ${OTHER}`, `2: ${ELEMENT}`],
    "kind-SpreadAssignment.ts": [`2: ${RET}`, `2: ${OTHER}`, `2: ${PLACE} (SpreadAssignment)`],
    "kind-ExpressionWithTypeArguments.ts": [`2: ${TYPE}`, `3: ${RET}`, `5: ${TYPE}`, `5: ${OTHER}`],
    "kind-HeritageClause.ts": [`2: ${TYPE}`, `3: ${RET}`, `5: ${TYPE}`, `5: ${OTHER}`],
    "kind-ForInStatement.ts": [`4: ${PLACE} (ForInStatement)`],
    "kind-ForOfStatement.ts": [`2: ${PARAM}`, `3: ${VAR}`, `3: ${OTHER}`, `3: ${MEMBER}`],
    "kind-SwitchStatement.ts": [`3: ${PLACE} (SwitchStatement)`],
    "kind-CaseClause.ts": [`4: ${PLACE} (CaseClause)`],
    "kind-ThrowStatement.ts": [`3: ${PLACE} (ThrowStatement)`],
    "kind-ExportAssignment.ts": [`2: ${RET}`, `2: ${PLACE} (ArrowFunction)`, `3: ${OTHER}`],
    "kind-JsxSelfClosingElement.tsx": [`3: ${OTHER}`],
    "kind-JsxOpeningElement.tsx": [`3: ${OTHER}`],
    "kind-JsxClosingElement.tsx": [`3: ${OTHER}`],
    "kind-JsxSpreadAttribute.tsx": [`4: ${VAR}`, `4: ${OTHER}`, `4: ${PROP}`, `5: ${OTHER}`],
    "kind-ConditionalExpression.ts": [`2: ${PLACE} (ConditionalExpression)`],
    "kind-AwaitExpression.ts": [`3: ${PLACE} (AwaitExpression)`],
    "kind-ElementAccessExpression.ts": [`2: ${PLACE} (ElementAccessExpression)`],
    "kind-VariableDeclaration.ts": [`3: ${VAR}`, `3: ${PLACE} (VariableDeclaration)`],
    "kind-Parameter.ts": [`2: ${PLACE} (Parameter)`],
    "kind-PropertyDeclaration.ts": [`2: ${RET}`, `2: ${TYPE}`, `2: ${OTHER}`, `3: ${VAR}`, `3: ${PLACE} (PropertyDeclaration)`],
    "kind-BindingElement.ts": [`3: ${PLACE} (BindingElement)`],
    "kind-ReturnStatement.ts": [`2: ${RET}`, `3: ${PLACE} (ReturnStatement)`],
    "kind-ArrowFunction.ts": [`2: ${RET}`, `3: ${OTHER}`, `3: ${RET}`, `3: ${PLACE} (ArrowFunction)`],
    "kind-VoidExpression.ts": [`3: ${PLACE} (VoidExpression)`],
    "kind-IfStatement.ts": [`3: ${PLACE} (IfStatement)`],
    "kind-WhileStatement.ts": [`3: ${PLACE} (WhileStatement)`],
    "kind-DoStatement.ts": [`4: ${PLACE} (DoStatement)`],
    "kind-ForStatement.ts": [`3: ${PLACE} (ForStatement)`],
    "kind-ExpressionStatement.ts": [`3: ${PLACE} (ExpressionStatement)`],
  });
  for (const k of DIAGNOSED) assert.match(run({ [kindFile(k)]: KIND_FIXTURES[k] })[kindFile(k)].join("\n"), /diagnostic TS\d+/, k);
});

test("binding patterns over a holder: the daemon, request, a parameter pattern, a computed key, nested, a union, assignment patterns and defaults", () => {
  assert.deepEqual(run(PATTERNS), {
    "b-daemon.ts": [`2: ${RET}`, `3: ${VAR}`, `3: ${BINDING}`, `3: ${PLACE} (VariableDeclaration)`, `4: ${DAEMON}`],
    "b-request.ts": [`3: ${VAR}`, `3: ${DAEMON}`, `3: ${MEMBER}`],
    "b-param.ts": ["2: a props parameter whose holding property is not exactly ModuleContext or Pick<ModuleContext, \"daemon\">"],
    "b-computed.ts": [`4: ${VAR}`, "4: a computed key in a module", `4: ${PLACE} (VariableDeclaration)`],
    "b-nested.ts": [`2: ${PARAM}`, `3: ${VAR}`, `3: ${BINDING}`, `3: ${OTHER}`],
    "b-nested-array.ts": [`2: ${PARAM}`, `3: ${VAR}`, `3: ${BINDING}`, `3: ${OTHER}`],
    "b-union.ts": [`2: ${PARAM}`, `3: ${VAR}`, `3: ${BINDING}`, `3: ${OTHER}`, `4: ${DAEMON}`],
    "b-assign.ts": [`4: ${OTHER}`, `4: ${ELEMENT}`],
    "b-default.ts": [`3: ${PLACE} (BindingElement)`],
  });
});

test("throw, callbacks, overloads, implements, for-of targets, ambient declarations, useImperativeHandle, providers and the cast rule", () => {
  assert.deepEqual(run(ESCAPES), {
    "r-throw.ts": [`4: ${PLACE} (ThrowStatement)`],
    "r-named-callback.ts": [`3: ${OTHER}`, `3: ${ELEMENT}`],
    "r-function-assign.ts": [`4: ${VAR}`, `5: ${OTHER}`, `5: ${ARG}`],
    "r-overload.ts": ["2: an overload or bodiless signature that takes the daemon", `6: ${OTHER}`, `6: ${ARG}`],
    "r-implements.ts": [`2: ${TYPE}`, "3: an overload or bodiless signature that takes the daemon"],
    "r-for-of-target.ts": [`4: ${OTHER}`, `4: ${ELEMENT}`],
    "r-declare-global.ts": [`2: ${AMBIENT}`, "4: a property type that holds the daemon"],
    "r-namespace.ts": [`1: ${AMBIENT}`],
    "r-imperative-handle.tsx": [`3: ${PARAM}`, `4: ${OTHER}`, `4: ${RET}`, `4: ${PLACE} (ArrowFunction)`, `4: ${ELEMENT}`],
    "r-cast-function.ts": [`2: ${CAST}`],
    "r-cast-daemon.ts": [`1: ${CAST}`],
    "r-daemon-like-other.ts": [`1: ${TYPE}`, `5: ${PARAM}`, `5: ${OTHER}`],
    "r-setter-unknown.tsx": [`5: ${ARG}`],
    "r-jsx-unknown-prop.tsx": ["5: a JSX attribute that is not a ModuleContext prop of the module's own component"],
    "r-provider.tsx": [`3: ${VAR}`, `3: ${OTHER}`, `4: ${OTHER}`, "4: a JSX attribute that is not a ModuleContext prop of the module's own component"],
    "r-assign-unknown.ts": [`4: ${PLACE} (ExpressionStatement)`, `4: ${PLACE} (BinaryExpression)`],
    "r-return-unknown.ts": [`3: ${PLACE} (ReturnStatement)`],
    "r-unary-plus.ts": [`2: ${PLACE} (PrefixUnaryExpression)`],
    "r-for-initializer.ts": [`3: ${PLACE} (ForStatement)`],
    "r-cast-any.ts": [`2: ${CAST}`],
    "r-index.ts": [`2: ${PARAM}`, `3: ${OTHER}`],
    "r-jsx-child.tsx": [`4: ${OTHER}`],
    "r-binary-plus.ts": [`2: ${PLACE} (BinaryExpression)`],
    "r-cast-data.ts": [],
  });
});

test("the ways a holder could become a non-holder type: library members, opaque casts, widened literals, slots, this, own React names, pattern defaults", () => {
  assert.deepEqual(run(WIDENING), {
    "c1-value-of.ts": [`2: ${MEMBER}`],
    "c1-then.ts": [`2: ${RET}`, `2: ${PARAM}`, `2: ${OTHER}`],
    "c1-poc.ts": [`3: ${MEMBER}`, "4: a computed key in a module"],
    "c1-cast-object.ts": [`2: ${CAST}`],
    "c1-cast-empty.ts": [`2: ${CAST}`],
    "c2-widen.ts": [`3: ${ELEMENT}`],
    "c3-setter.ts": [`2: ${TYPE}`, `4: ${VAR}`, `5: ${OTHER}`, `7: ${VAR}`, `8: ${OTHER}`, `11: ${PARAM}`, `12: ${PLACE} (ExpressionStatement)`, `12: ${OTHER}`, `12: ${PLACE} (BinaryExpression)`],
    "c3-setter-slot.ts": [`2: ${TYPE}`, `3: ${VAR}`, `3: ${OTHER}`, `5: ${OTHER}`, `7: ${PARAM}`, `8: ${OTHER}`, `12: ${PARAM}`, `13: ${OTHER}`],
    "c3-union-slot.ts": [`4: ${VAR}`, `5: ${OTHER}`, `5: ${ARG}`],
    "c3-construct.ts": [`6: ${VAR}`, `7: ${OTHER}`, `7: ${ARG}`],
    "c3-computed-method.ts": [`4: ${VAR}`, "5: a computed key in a module", `9: ${OTHER}`, `9: ${ARG}`],
    "c3-getter.ts": [`3: ${TYPE}`, "4: an overload or bodiless signature that takes the daemon", `6: ${VAR}`, `13: ${OTHER}`, `13: ${ARG}`],
    "c4-this.ts": [`2: ${TYPE}`, `3: ${RET}`, `5: ${MEMBER}`, `5: ${OTHER}`, `6: ${OTHER}`],
    "c4-keep-this.ts": [`2: ${TYPE}`, `3: ${RET}`, `4: ${OTHER}`, `6: ${MEMBER}`, `6: ${OTHER}`],
    "c5-dispatch.ts": [`4: ${ARG}`],
    "c6-default.ts": [`4: ${PROP}`],
    "x-element-write.ts": [`4: ${PLACE} (ExpressionStatement)`, `4: ${PLACE} (BinaryExpression)`],
    "x-rest-wider.ts": [`2: ${RET}`, `2: ${OTHER}`, `2: ${ELEMENT}`, `4: ${VAR}`, `4: ${OTHER}`, `5: ${OTHER}`, `5: ${ARG}`],
    "x-alias-strip.ts": [`4: ${PLACE} (VariableDeclaration)`],
    "x-mapped-strip.ts": [`4: ${PLACE} (VariableDeclaration)`],
    "x-deps-literal.ts": [`3: ${OTHER}`, `3: ${PROP}`],
    "x-depth.ts": [`2: ${OTHER}`],
  });
});

test("a declaration file, a .js or .mts script, a node_modules or @types directory or a symbolic link in a module's src refuses the package", () => {
  const base = mkdtempSync(join(tmpdir(), "module-typed-"));
  try {
    symlinkSync(join(REPO, "node_modules"), join(base, "node_modules"));
    mkdirSync(join(base, "packages"));
    symlinkSync(join(REPO, "packages/shell-sdk"), join(base, "packages/shell-sdk"));
    cpSync(join(REPO, "tsconfig.base.json"), join(base, "tsconfig.base.json"));
    cpSync(join(REPO, "packages/module-files"), join(base, "packages/module-files"), { recursive: true, filter: (p) => !/[\\/](dist|node_modules)$/.test(p) });
    const src = join(base, "packages/module-files/src");
    writeFileSync(join(src, "aug.d.ts"), "export {};\n");
    writeFileSync(join(src, "style.d.css.ts"), "export {};\n");
    mkdirSync(join(src, "node_modules"));
    symlinkSync(join(REPO, "packages/shell-sdk/src/ids.ts"), join(src, "linked.ts"));
    writeFileSync(join(src, "plain.js"), "export const a = 1;\n");
    writeFileSync(join(src, "esm.mts"), "export const a = 1;\n");
    mkdirSync(join(src, "@types"));
    const v = checkModuleTyped(base, "module-files");
    for (const f of ["aug.d.ts", "style.d.css.ts", "node_modules", "linked.ts", "plain.js", "esm.mts", "@types"]) assert.ok(v.includes(`${AT}${f}: a declaration file, a script that is not .ts or .tsx, a node_modules or @types directory, or a symbolic link in a module's src`), `${f}: ${v.join("\n")}`);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a package tsconfig that sets any option the build does not, or another value, is refused, and the value never reaches the scan", () => {
  const cfg = join(REPO, "packages/module-files/tsconfig.json");
  const base = JSON.parse(readFileSync(cfg, "utf8"));
  const with_ = (o, top = {}) => JSON.stringify({ ...base, ...top, compilerOptions: { ...base.compilerOptions, ...o } });
  const scan = (text, files = {}) => checkModuleTyped(REPO, "module-files", new Map([[cfg, text], ...Object.entries(files).map(([k, t]) => [k.startsWith("<repo>/") ? join(REPO, k.slice(7)) : join(SRC, k), t])]));
  const SETS = (k) => `packages/module-files/tsconfig.json: module tsconfig sets ${k}`;
  const rp = JSON.parse(readFileSync(join(REPO, "node_modules/@types/react/package.json"), "utf8"));
  const evil = JSON.stringify({ ...rp, exports: { ...rp.exports, ".": { evil: { default: "./evil.d.ts" }, ...rp.exports["."] } } });
  const FACTORY = { "fact.ts": 'import { createElement } from "react";\nexport function h(t: Parameters<typeof createElement>[0], p: object | null) {\n  return createElement(t, p);\n}\n', "fh.tsx": 'import { h } from "./fact.js";\nexport const e = <p>x</p>;\n' };
  // [options, the fixture's files, what the fixed scan gives for them (each hostile value would change it)]
  const CASES = [
    [{ noCheck: true }, { "nc.ts": 'export const n: number = "x";\n' }, /nc\.ts:1: diagnostic TS2322/],
    [{ moduleSuffixes: [".evil", ""] }, { "h.evil.ts": "export const h = 1;\n", "h.ts": "export const h = 2;\n", "use.ts": 'import { h } from "./h.js";\nexport const u: 2 = h;\n' }, null],
    [{ types: ["node", "react"] }, { "t.ts": "export const t = typeof process;\n" }, /t\.ts:1: diagnostic TS2(580|591|304)/],
    [{ strict: false, noImplicitAny: false }, { "loose.ts": "export const f = (x) => x;\n" }, /loose\.ts:1: diagnostic TS7006/],
    [{ strictFunctionTypes: false }, { "sf.ts": "export const g: (x: string | number) => void = (x: string) => void x;\n" }, /sf\.ts:1: diagnostic TS2322/],
    [{ noImplicitThis: false }, { "nt.ts": "export function f() {\n  return this;\n}\n" }, /nt\.ts:2: diagnostic TS2683/],
    [{ useUnknownInCatchVariables: false }, { "uc.ts": "export function f() {\n  try {\n    return 1;\n  } catch (e) {\n    return e.anything;\n  }\n}\n" }, /uc\.ts:5: diagnostic TS18046/],
    [{ strictBindCallApply: false }, { "bc.ts": "const n = (s: string) => s.length;\nexport const f = () => n.call(undefined, 5);\n" }, /bc\.ts:2: diagnostic TS2345/],
    [{ rootDirs: ["./src", "./test"] }, { "rd.ts": 'export { render } from "./render.js";\n' }, /rd\.ts:1: diagnostic TS2307/],
    [{ baseUrl: "." }, { "bu.ts": 'export { x } from "src/text.js";\n' }, /bu\.ts:1: diagnostic TS2307/],
    [{ paths: { react: ["./src/fake-react.ts"] } }, { "fake-react.ts": "export const onlyInFake = 1;\n", "pr.ts": 'export { onlyInFake } from "react";\n' }, /pr\.ts:1: diagnostic TS2305/],
    [{ typeRoots: ["../../node_modules/zod"] }, { "tr.ts": '/// <reference types="v3" />\nexport const t = 1;\n' }, /tr\.ts:1: diagnostic TS2688/],
    [{ customConditions: ["evil"] }, { "<repo>/node_modules/@types/react/package.json": evil, "<repo>/node_modules/@types/react/evil.d.ts": "export declare const onlyEvil: number;\n", "cc.ts": 'export { onlyEvil } from "react";\n' }, /cc\.ts:1: diagnostic TS2305/],
    [{ allowArbitraryExtensions: true }, { "ae.ts": 'import { k } from "./style.css";\nexport const u = k;\n' }, /ae\.ts:1: diagnostic TS2307/],
    [{ jsx: "react", jsxFactory: "h" }, FACTORY, /fh\.tsx:1: diagnostic TS6133/],
    [{ jsx: "react", jsxFactory: "h", jsxFragmentFactory: "h" }, FACTORY, /fh\.tsx:1: diagnostic TS6133/],
    [{ jsx: "react", reactNamespace: "h" }, FACTORY, /fh\.tsx:1: diagnostic TS6133/],
    [{ jsxImportSource: "preact" }, { "pi.tsx": "export const e = <p>x</p>;\n" }, null],
    [{ moduleResolution: "bundler", module: "preserve" }, { "mr.ts": 'export { x } from "./text";\n' }, /mr\.ts:1: diagnostic TS2835/],
    [{ allowImportingTsExtensions: true }, { "ie.ts": 'export { TEXT } from "./text.ts";\n' }, /ie\.ts:1: diagnostic TS5097/],
    [{ noUncheckedIndexedAccess: false }, { "ui.ts": "export const f = (a: readonly string[]): string => a[0];\n" }, /ui\.ts:1: diagnostic TS2322/],
    [{ exactOptionalPropertyTypes: false }, { "eo.ts": "export const o: { a?: string } = { a: undefined };\n" }, /eo\.ts:1: diagnostic TS2375/],
    [{ lib: ["ES2023"] }, { "lb.ts": "export const d = typeof AbortController;\n" }, null],
    [{ target: "ES5" }, null, null],
    [{ plugins: [{ name: "x" }] }, null, null],
    [{ rootDir: "./src" }, null, null],
    [{ outDir: "out" }, null, null],
    [{ resolveJsonModule: true }, null, null],
    [{ isolatedModules: false, verbatimModuleSyntax: false }, null, null],
    // Emit: a lower target with no helpers makes a props parameter call a global `__rest` the module could define.
    [{ noEmitHelpers: true }, null, null],
    [{ importHelpers: true }, null, null],
    [{ target: "ES2017", noEmitHelpers: true }, null, null],
    [{ jsx: "react-jsxdev" }, null, null],
  ];
  for (const [o, files, re] of CASES) {
    const got = scan(with_(o), files ?? {});
    for (const k of Object.keys(o)) assert.ok(got.includes(SETS(k)), `${k}: ${got.slice(0, 4).join(" | ")}`);
    const fixed = scan(JSON.stringify(base), files ?? {});
    assert.deepEqual(got.filter((x) => !x.includes("module tsconfig sets")), fixed, `${Object.keys(o).join(",")}: the scan is the same as with the build's own tsconfig`);
    if (re !== null) assert.match(fixed.join("\n"), re, Object.keys(o).join(","));
  }
  assert.deepEqual(scan(with_({}, { watchOptions: { watchFile: "useFsEvents" } })), [SETS("watchOptions")], "a top-level key past the file set");
  assert.deepEqual(scan(with_({}, { exclude: ["test"], files: [] })), [SETS("exclude"), SETS("files")], "no file set key but include and references");
  const AT = "packages/module-files/tsconfig.json: module tsconfig";
  assert.deepEqual(scan(with_({}, { include: ["src", "test", "../shell-core/src"] })), [`${AT} includes ["src","test"] only`], "another include");
  assert.deepEqual(scan(with_({}, { references: [{ path: "../shell-sdk" }, { path: "../shell-core" }] })), [`${AT} references the SDK only`], "another reference");
  for (const ext of [undefined, "../../tsconfig.json", "./other.json"]) assert.ok(scan(JSON.stringify({ ...base, extends: ext })).includes("packages/module-files/tsconfig.json: module tsconfig extends ../../tsconfig.base.json only"), String(ext));
});

test("the scan's fixed options equal what the build's tsconfig sets (types and the emit options apart)", () => {
  const fixed = fixedOptions("sdk");
  for (const [k, ok] of Object.entries(PACKAGE_ALLOWED)) {
    if (["types", "declaration", "composite", "sourceMap", "rootDir", "outDir"].includes(k)) continue;
    assert.ok(ok(fixed[k], "/p"), k);
  }
  assert.deepEqual(fixed.types, [], "no global types");
  assert.deepEqual(fixed.paths, { "@axis/shell-sdk": ["sdk"] });
  for (const k of ["noImplicitAny", "strictNullChecks", "strictFunctionTypes", "strictBindCallApply", "strictPropertyInitialization", "useUnknownInCatchVariables", "noImplicitThis", "alwaysStrict"]) assert.equal(fixed[k], true, k);
});

// ---- completeness ------------------------------------------------------------------------------------------------------

/** Kinds that never have a value child in a module's source, by why (checked against the repository's sources below). */
const NO_VALUE_CHILD = {
  // Declarations, names, containers and statements whose children are names, statements, members or blocks.
  structural: ["QualifiedName", "TypeParameter", "PropertySignature", "MethodSignature", "MethodDeclaration", "ClassStaticBlockDeclaration", "Constructor", "GetAccessor", "SetAccessor", "CallSignature", "ConstructSignature", "IndexSignature", "ObjectBindingPattern", "FunctionExpression", "ClassExpression", "OmittedExpression", "MetaProperty", "SemicolonClassElement", "Block", "EmptyStatement", "VariableStatement", "ContinueStatement", "BreakStatement", "LabeledStatement", "TryStatement", "DebuggerStatement", "VariableDeclarationList", "FunctionDeclaration", "ClassDeclaration", "InterfaceDeclaration", "TypeAliasDeclaration", "EnumDeclaration", "ModuleDeclaration", "ModuleBlock", "CaseBlock", "NamespaceExportDeclaration", "ImportEqualsDeclaration", "ImportDeclaration", "ImportClause", "NamespaceImport", "NamedImports", "ImportSpecifier", "ExportDeclaration", "NamedExports", "NamespaceExport", "ExportSpecifier", "ExternalModuleReference", "JsxOpeningFragment", "JsxClosingFragment", "JsxAttributes", "JsxNamespacedName", "DefaultClause", "CatchClause", "ImportAttributes", "ImportAttribute", "ImportTypeAssertionContainer", "SourceFile", "ObjectLiteralExpression", "TemplateExpression"],
  // Their value children are JSX elements only (JSX.Element never holds); a value in braces is a JsxExpression (decided).
  jsx: ["JsxElement", "JsxFragment", "JsxAttribute"],
  // Its only expression children are holes.
  holes: ["ArrayBindingPattern"],
  // Never produced by the parser (the checker's or the emitter's own nodes).
  synthetic: ["SyntheticExpression", "MissingDeclaration", "Bundle", "SyntaxList", "NotEmittedStatement", "NotEmittedTypeElement", "PartiallyEmittedExpression", "CommaListExpression", "SyntheticReferenceExpression", "Count"],
};
const inRange = (v, a, b) => v >= K[a] && v <= K[b];
/** Tokens, keywords, trivia, JSDoc and type nodes: no value child, or erased (the rule does not walk into types). */
const ranged = (v) => inRange(v, "FirstToken", "LastToken") || inRange(v, "FirstTriviaToken", "LastTriviaToken") || inRange(v, "FirstJSDocNode", "LastJSDocNode") || inRange(v, "FirstTypeNode", "LastTypeNode");

test("completeness: every syntax kind is decided, refused with a fixture, or has no value child (none twice)", () => {
  const all = [...new Set(Object.values(K).filter((v) => typeof v === "number"))].filter((v) => !ranged(v));
  const decided = new Set([...DECIDED].map(kindName));
  const fixtured = new Set(Object.keys(KIND_FIXTURES));
  const none = new Set(Object.values(NO_VALUE_CHILD).flat());
  const missing = all.map(kindName).filter((k) => !decided.has(k) && !fixtured.has(k) && !none.has(k));
  assert.deepEqual(missing, [], "a kind nobody decided: decide it in module-typed-exact.mjs, refuse it with a fixture, or show it has no value child");
  for (const k of fixtured) assert.ok(!decided.has(k) && !none.has(k), `${k} classified twice`);
  for (const k of none) assert.ok(!decided.has(k), `${k} classified twice`);
  for (const k of [...fixtured, ...none]) assert.ok(K[k] !== undefined, `${k} is not a syntax kind`);
});

test("completeness: in every source file of the repository, no value has a parent listed as having no value child", () => {
  const files = [];
  const walk = (d) => {
    if (!statSync(d, { throwIfNoEntry: false })?.isDirectory()) return;
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (n === "node_modules" || n === "dist") continue;
      if (!statSync(p, { throwIfNoEntry: false })) continue;
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(n) && !n.endsWith(".d.ts")) files.push(p);
    }
  };
  for (const d of readdirSync(join(REPO, "packages"))) walk(join(REPO, "packages", d, "src"));
  walk(join(REPO, "apps/desktop/renderer"));
  walk(join(REPO, "apps/desktop/main"));
  const literal = new Set([K.StringLiteral, K.NumericLiteral, K.BigIntLiteral, K.NoSubstitutionTemplateLiteral, K.RegularExpressionLiteral, K.TrueKeyword, K.FalseKeyword, K.NullKeyword]);
  const jsxElement = new Set([K.JsxElement, K.JsxSelfClosingElement, K.JsxFragment]);
  const asName = (p, c) => ["name", "propertyName", "tagName", "label"].some((k) => p[k] === c);
  const bad = [];
  const texts = [...files.map((f) => [f, readFileSync(f, "utf8")]), ...[OPEN_WORLD, PATTERNS, ESCAPES, KIND_SUPPORT].flatMap((s) => Object.entries(s)), ...Object.entries(KIND_FIXTURES).map(([k, t]) => [kindFile(k), t])];
  for (const [f, text] of texts) {
    const sf = ts.createSourceFile(f, text, ts.ScriptTarget.Latest, true, f.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (n) => {
      if (inRange(n.kind, "FirstTypeNode", "LastTypeNode")) return;
      ts.forEachChild(n, (c) => {
        const value = ts.isExpression(c) && !literal.has(c.kind) && !asName(n, c);
        const k = kindName(n.kind);
        if (value && NO_VALUE_CHILD.structural.includes(k)) bad.push(`${f}: ${k} > ${kindName(c.kind)}`);
        if (value && NO_VALUE_CHILD.jsx.includes(k) && !jsxElement.has(c.kind)) bad.push(`${f}: ${k} > ${kindName(c.kind)}`);
        if (value && NO_VALUE_CHILD.holes.includes(k) && c.kind !== K.OmittedExpression) bad.push(`${f}: ${k} > ${kindName(c.kind)}`);
        if (NO_VALUE_CHILD.synthetic.includes(k)) bad.push(`${f}: ${k} from the parser`);
        visit(c);
      });
    };
    visit(sf);
  }
  assert.ok(files.length > 500, `${files.length} files`);
  assert.deepEqual(bad.slice(0, 20), []);
});
