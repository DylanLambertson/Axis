// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The typed module rule's smallest capability (scripts/lint/module-typed-exact.mjs): a value that holds the daemon is
// ModuleContext or Pick<ModuleContext, "daemon">, by symbol, and stands in five places only. Each allowed form once, the
// nearest refused form next to each, an SDK member that returns a holder, and the UI packages a module may import exporting
// no hook-like name of another package (a hook's dependency array is the one place a holder leaves by name).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript6";
import { checkModuleTyped } from "../../scripts/lint/module-typed.mjs";
import { EXACT, NEAR, OTHER_LIB, SDK_HOLDER, SUPPORT } from "./module-typed-limits-cases.mjs";
import { ARG, AT, BINDING, DAEMON, ELEMENT, MEMBER, none, OTHER, PARAM, PLACE, PROP, REPO, RET, runSet, SRC, TYPE, VAR } from "./module-typed-messages.mjs";

test("the two exact types in each of the five places: a parameter, an own function's or component's argument, x.daemon.request and SDK calls, a hook dependency, inspection", () => {
  assert.deepEqual(runSet(EXACT, SUPPORT), none(EXACT));
});

test("the nearest refused form next to each: a third type, a library generic, a declared type, a closure letting it out, this.ctx as a dependency, an intent or a command callback, a reassignable function", () => {
  const lib = new Map(Object.entries(OTHER_LIB).map(([k, t]) => [join(REPO, k.slice("<repo>/".length)), t]));
  assert.deepEqual(runSet(NEAR, SUPPORT, lib), {
    "n-pick-two.ts": [`2: ${PARAM}`, `3: ${OTHER}`],
    "n-pick-generic.ts": [`2: ${RET}`, `2: ${PARAM}`, `3: ${OTHER}`],
    "n-local-pick.ts": [`3: ${PARAM}`, `4: ${OTHER}`],
    "n-alias.ts": [`2: ${TYPE}`],
    "n-pick-bind.ts": [`2: ${RET}`, `2: ${PARAM}`, `4: ${OTHER}`],
    "n-pick-alias.ts": [`2: ${TYPE}`, `3: ${PARAM}`, `4: ${OTHER}`],
    "n-union-both.ts": [`2: ${PARAM}`],
    "n-narrow.ts": [`5: ${PARAM}`],
    "n-readonly.ts": [`2: ${PARAM}`, `3: ${OTHER}`],
    "n-intersection.ts": [`2: ${PARAM}`, `3: ${OTHER}`],
    "n-type-param.ts": [`2: ${TYPE}`, `2: ${PARAM}`, `3: ${OTHER}`],
    "n-lib-generic.ts": [`2: ${RET}`, `2: ${PARAM}`, `4: ${OTHER}`],
    "n-lib-generic-var.ts": [`3: ${VAR}`, `3: ${OTHER}`, `4: ${VAR}`, `5: ${OTHER}`],
    "n-structural.ts": [`2: ${PARAM}`, `3: ${OTHER}`],
    "n-interface.ts": [`2: ${TYPE}`, "3: a property type that holds the daemon", `5: ${TYPE}`],
    "n-own-daemon-like.ts": [`1: ${TYPE}`],
    "n-closure-assign.ts": [`5: ${PLACE} (ExpressionStatement)`, `5: ${PLACE} (BinaryExpression)`],
    "n-closure-arg.ts": [`6: ${ARG}`],
    "n-closure-return.ts": [`3: ${RET}`, `3: ${OTHER}`, `3: ${PLACE} (ArrowFunction)`],
    "n-closure-push.ts": [`3: ${ARG}`],
    "n-this-deps.ts": [`3: ${TYPE}`, `4: ${RET}`, `6: ${ELEMENT}`, `6: ${OTHER}`],
    "n-deps-member.ts": [`3: ${PARAM}`, `4: ${ELEMENT}`, `4: ${OTHER}`],
    "n-intent.tsx": [`4: ${RET}`, `4: ${OTHER}`],
    "n-command.tsx": [`4: ${OTHER}`],
    "n-route-other.tsx": [`5: ${VAR}`, `5: ${OTHER}`, `6: ${OTHER}`],
    "n-let-fn.ts": [`2: ${VAR}`, `2: ${OTHER}`, `3: ${OTHER}`, `5: ${OTHER}`],
    "n-fn-value.ts": [`5: ${RET}`, `5: ${OTHER}`],
    "n-member-value.ts": [`2: ${MEMBER}`],
    "n-omit.ts": [`2: ${RET}`, `2: ${PARAM}`, `2: ${OTHER}`],
    "n-pick-other.ts": [`2: ${PARAM}`, `3: ${OTHER}`],
    "n-lib-method.ts": [`2: ${MEMBER}`],
    "n-var-contract.ts": [`2: ${DAEMON}`],
    "n-var-method.ts": [`2: ${DAEMON}`],
    "n-react-other.ts": [`3: ${RET}`, `3: ${OTHER}`],
    "n-own-create.ts": [`6: ${OTHER}`, `6: ${PROP}`],
    "n-create-lib.ts": [`3: ${RET}`, `3: ${OTHER}`, `3: ${PROP}`],
    "n-command-return.tsx": [`4: ${RET}`, `4: ${OTHER}`],
    "n-own-route.tsx": [`5: ${RET}`, `5: ${OTHER}`],
    "n-array-param.ts": ["2: a destructured parameter that holds the daemon other than as props"],
    "n-overload-props.ts": ["2: an overload or bodiless signature that takes the daemon", "2: a destructured parameter that holds the daemon other than as props", `6: ${OTHER}`, `6: ${PROP}`],
    "n-nested-props.ts": ["2: a props parameter whose holding property is not exactly ModuleContext or Pick<ModuleContext, \"daemon\">", `2: ${BINDING}`],
    "n-route-condition.tsx": [`4: ${OTHER}`],
    "n-react-props.ts": [`3: ${RET}`, `3: ${PARAM}`, `4: ${OTHER}`, `6: ${RET}`, `6: ${OTHER}`, `6: ${PROP}`],
    "n-own-create-typed.ts": [`6: ${OTHER}`, `6: ${PROP}`],
    "n-other-hooks.ts": [`3: ${OTHER}`, `3: ${ELEMENT}`],
    "n-uncalled-member.ts": [`3: ${MEMBER}`],
    "n-reference.ts": ["1: a triple-slash reference directive"],
  });
});

test("an SDK member call is allowed only when its result does not hold the daemon, and an SDK function is not the module's own", () => {
  const host = join(REPO, "packages/shell-sdk/src/host.ts");
  const index = join(REPO, "packages/shell-sdk/src/index.ts");
  const text = readFileSync(host, "utf8");
  assert.ok(text.includes(SDK_HOLDER.from));
  assert.ok(text.includes(SDK_HOLDER.daemonFrom));
  const sdk = new Map([[host, text.replace(SDK_HOLDER.from, SDK_HOLDER.to).replace(SDK_HOLDER.daemonFrom, SDK_HOLDER.daemonTo)], [index, readFileSync(index, "utf8") + SDK_HOLDER.index]]);
  assert.deepEqual(runSet(SDK_HOLDER.files, {}, sdk), {
    "s-self.ts": [`2: ${MEMBER}`],
    "s-id.ts": [],
    "s-other.ts": [`2: ${DAEMON}`],
    "s-helper.ts": [`3: ${OTHER}`, `3: ${ARG}`],
  });
});

test("the UI packages a module may import export no hook-like name, and re-export nothing from another package", () => {
  for (const pkg of ["ui", "ui-editor"]) {
    const dir = join(REPO, "packages", pkg, "src");
    for (const f of readdirSync(dir).filter((n) => /\.tsx?$/.test(n))) {
      const sf = ts.createSourceFile(f, readFileSync(join(dir, f), "utf8"), ts.ScriptTarget.Latest, true);
      for (const s of sf.statements) {
        if (ts.isExportDeclaration(s) && s.moduleSpecifier !== undefined) assert.match(s.moduleSpecifier.text, /^\.\//, `${pkg}/${f}: re-exports only its own files`);
        const names = ts.isExportDeclaration(s) && s.exportClause !== undefined && ts.isNamedExports(s.exportClause) ? s.exportClause.elements.map((e) => e.name.text) : ts.canHaveModifiers(s) && (ts.getModifiers(s) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ? (ts.isVariableStatement(s) ? s.declarationList.declarations.map((d) => d.name.getText(sf)) : [s.name?.getText(sf) ?? ""]) : [];
        for (const n of names) assert.doesNotMatch(n, /^use[A-Z]/, `${pkg}/${f}: ${n}`);
      }
    }
  }
});

test("a triple-slash reference and a .d.<ext>.ts name are refused in a module's source", () => {
  // A refused file stops the package before any file is read, so the two are checked apart.
  const refs = checkModuleTyped(REPO, "module-files", new Map([[join(SRC, "lib-ref.ts"), '/// <reference lib="dom" />\nexport const a = 1;\n'], [join(SRC, "path-ref.ts"), '/// <reference path="./text.ts" />\nexport const b = 1;\n']]));
  assert.deepEqual(refs, [`${AT}lib-ref.ts:1: a triple-slash reference directive`, `${AT}path-ref.ts:1: a triple-slash reference directive`]);
  assert.deepEqual(checkModuleTyped(REPO, "module-files", new Map([[join(SRC, "x.d.json.ts"), "export {};\n"]])), [
    `${AT}x.d.json.ts: a declaration file, a script that is not .ts or .tsx, a node_modules or @types directory, or a symbolic link in a module's src`,
  ]);
});

test("a JSX pragma is refused in every comment form and case TypeScript reads (and as any @jsx text)", () => {
  const P = {
    "j-jsx.ts": "/** @jsx h */\nexport const a = 1;\n",
    "j-frag.ts": "/* @jsxFrag F */\nexport const a = 1;\n",
    "j-source.ts": "// @jsxImportSource x\nexport const a = 1;\n",
    "j-runtime.ts": "/** @JSXRuntime classic */\nexport const a = 1;\n",
    "j-text.ts": 'export const a = "@jsx";\n',
  };
  assert.deepEqual(runSet(P), Object.fromEntries(Object.keys(P).map((k) => [k, ["1: a JSX pragma"]])));
});
