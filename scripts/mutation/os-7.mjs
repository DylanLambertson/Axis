// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for the module system core (OS-7 PR 1) and the module pins (OS-20 part 2): the compiled @axis/shell-sdk
// (snapshot reader, manifest reader, registry, host, intents, reserved ids) and the module lint rules.
//
//   npm run build && node scripts/mutation/os-7.mjs "$PWD"
//
// Each mutant edits ONE file, runs the tests that must catch it, and restores the file (scripts/mutation/run.mjs). Not part of
// the gate.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const D = `${root}/packages/shell-sdk/dist`;
const F = {
  s: `${D}/src/snapshot.js`,
  r: `${D}/src/reader.js`,
  g: `${D}/src/registry.js`,
  h: `${D}/src/host.js`,
  i: `${D}/src/intents.js`,
  d: `${D}/src/ids.js`,
  c: `${D}/src/contracts.js`,
  l: `${root}/scripts/lint/module-rules.mjs`,
  t: `${root}/test/packages/renderer-boundary-tree.mjs`,
  p: `${root}/test/packages/imports-rules.mjs`,
};
const SDK = ["bounds", "context", "failure", "intents", "limits", "lifecycle", "reader", "registry"].map((n) => `${D}/test/${n}.test.js`);
const T = {
  s: SDK, r: SDK, g: SDK, h: SDK, i: SDK,
  d: [...SDK, `${root}/apps/desktop/dist/tsc/test/module-ids.test.js`],
  c: [...SDK, "test/packages/shell-sdk-copies.test.mjs"],
  l: ["test/packages/module-boundary.test.mjs", "apps/desktop/test/bundle.test.mjs"],
  t: ["test/packages/renderer-boundary.test.mjs", "test/packages/module-boundary.test.mjs"],
  p: ["test/packages/module-boundary.test.mjs"],
};
const M = [
  // The snapshot reader (section 4).
  ["s", "S1 an ordinary read instead of the descriptor", '    if (d === undefined || !("value" in d))\n        refuse("manifest_unreadable");\n    return d.value;', "    return value[key];"],
  ["s", "S2 no prototype check", "    if (proto !== Object.prototype && proto !== null)", "    if (false)"],
  ["s", "S3 no closed-key check", "        if (!allowed.includes(key))\n            refuse(unknownKey);", ""],
  ["s", "S4 no array length cap", " || length < 0 || length > cap)", " || length < 0)"],
  ["s", "S5 holes and extra array keys", "    if (keys.length !== length + 1)", "    if (false)"],
  ["s", "S6 no cycle or repeated reference check", "    if (walk.seen.has(value))", "    if (false)"],
  ["s", "S7 no depth limit", "    if (walk.depth + 1 > walk.maxDepth)", "    if (false)", "with closed keys at every position no valid shape nests past 5, so the limit of 6 cannot be reached by a manifest or a payload; it stays as a second bound"],
  ["s", "S8 a diagnostic that echoes the thrown value", '        return { ok: false, code: "manifest_unreadable" };', '        return { ok: false, code: String(thrown) };'],
  ["s", "S9 the snapshot not frozen", "        Object.freeze(value);", ""],
  ["s", "S10 key count not checked before the descriptors", "    if (keys.length > Math.min(maxKeys, allowed.length))", "    if (false)"],
  ["s", "S11 the position's own key cap ignored", "Math.min(maxKeys, allowed.length)", "allowed.length"],
  ["s", "S12 the array key list trusted by its count", "        if (!expected.delete(key))", "        if (false)"],
  ["s", "S13 lone surrogates allowed in titles", "\\p{Cf}\\p{Cs}", "\\p{Cf}"],
  // The manifest reader (sections 2 and 7).
  ["r", "R1 approvals and audit allowed", "            if (CORE_ONLY_CONTRACTS.includes(name))", "            if (false)"],
  ["r", "R2 the terminal attach allowed", "                if ((SERVICE_ONLY_METHODS[name] ?? []).includes(m))", "                if (false)"],
  ["r", "R3 the contract checked but not the method", " || !MODULE_CONTRACTS[name].includes(m))", ")"],
  ["r", "R4 suffixes not unique per kind", '    if (new Set(ids).size !== ids.length)\n        refuse("manifest_shape");', ""],
  ["r", "R5 nav and tab routes not cross-checked", "(r.workspace === true) !== workspace", "false"],
  ["r", "R6 titles get the long limit", "const title = (value) => str(value, LIMITS.title);", "const title = (value) => str(value);"],
  ["r", "R7 control and bidi text allowed", " || !SAFE_TEXT.test(value))", ")"],
  ["r", "R10 core-only topics allowed", '            if (typeof t === "string" && CORE_ONLY_TOPICS.includes(t))', "            if (false)"],
  ["r", "R11 a service twice", "        if (new Set(services).size !== services.length)", "        if (false)", "requires.services is capped at 1 entry, so a duplicate is refused by the cap before the duplicate check; the check stands for when the list grows"],
  ["s", "S14 the thrown value probed with in", "REFUSALS.has(thrown))", '"code" in thrown)'],
  ["r", "R9 any manifest version", "        if (m.manifestVersion !== 1)", "        if (false)"],
  // The registry (section 3).
  ["g", "G1 core ids not reserved", "        if (CORE_IDS.includes(id)) {", "        if (false) {"],
  ["g", "G2 duplicates accepted", "        if (modules.some((m) => m.manifest.id === id)) {", "        if (false) {"],
  ["g", "G3 no module cap", "        if (index >= LIMITS.modules) {", "        if (false) {"],
  ["g", "G4 a blanket reservation of contract stems", "        if (CORE_IDS.includes(id)) {", "        if (CORE_IDS.includes(id) || /^axis\\.(files|social)$/.test(id)) {"],
  ["d", "G5 a frame namespace not reserved", '"axis.region", ', ""],
  ["c", "G6 the contract copy drifts", '"axis.files/1": Object.freeze(["list", "read", "stat"])', '"axis.files/1": Object.freeze(["list", "read"])'],
  // The host (sections 5 to 8).
  ["h", "H1 retire not idempotent", "        if (ctx.dead)\n            return;\n        ctx.dead = true;", "        ctx.dead = true;", "retire drains registrations and disposables with splice(0) before running them and abort is idempotent, so a second retire of the same context (even re-entrant, from a disposable) finds nothing to run; the dead check only saves that empty pass"],
  ["h", "H2 cleanup before marking dead", "        ctx.dead = true;\n        ctx.markRetired();\n        ctx.routes.clear();\n        ctx.sections.clear();\n        ctx.intents.clear();\n        for (const r of ctx.registrations.splice(0).reverse()) {\n            try {\n                r.dispose();\n            }\n            catch {\n                // A core registration that throws is still gone from the context.\n            }\n        }", "        ctx.markRetired();\n        ctx.routes.clear();\n        ctx.sections.clear();\n        ctx.intents.clear();\n        for (const r of ctx.registrations.splice(0).reverse()) {\n            try {\n                r.dispose();\n            }\n            catch {\n                // A core registration that throws is still gone from the context.\n            }\n        }\n        ctx.dead = true;"],
  ["h", "H3 a disposable run twice", "        for (const d of ctx.disposables.splice(0).reverse()) {", "        for (const d of ((x) => [...x, ...x])(ctx.disposables.splice(0).reverse())) {"],
  ["h", "H4 failure latched without retiring", "        if (e.ctx !== undefined)\n            this.retire(e.ctx);\n        // Reported once", "        // Reported once"],
  ["h", "H5 the pair's method not checked", " && manifest.requires.contracts[contract].includes(method);", ";"],
  ["h", "H6 no allow-list before send", "                    if (!allowed)\n", "                    if (false)\n"],
  ["h", "H7 a reply delivered after death", "return sent.then((result) => {\n                        if (ctx.dead)\n                            throw refusedDead();", "return sent.then((result) => {"],
  ["h", "H8 an old generation's import activates", "        if (e.gen !== gen || !e.enabled)", "        if (false)"],
  ["h", "H9 any ModuleError counts as this context's refusal", "ctx.deadRefusals.has(thrown)", "(thrown instanceof ModuleError)"],
  ["h", "H10 the first registered handler chosen", ".sort((a, b) => b.priority - a.priority || a.e.mod.index - b.e.mod.index);", ";"],
  ["h", "H11 a tie goes to the last listed", "|| a.e.mod.index - b.e.mod.index);", "|| b.e.mod.index - a.e.mod.index);"],
  ["h", "H12 a disabled handler not skipped", "handlers.find((h) => h.e.enabled && h.e.failed === undefined)", "handlers[0]"],
  ["h", "H13 undeclared topics allowed", "                    if (!(manifest.requires.topics ?? []).includes(topic))", "                    if (false)"],
  ["h", "H14 an undeclared command bound", "                    if (command === undefined)", "                    if (false)"],
  ["h", "H15 a terminal member on the context", "            ui: this.ports.ui,", "            terminals: Object.freeze({}),\n            ui: this.ports.ui,"],
  ["h", "H17 dispatch does not re-check after starting", "        if (!e.enabled || e.ctx === undefined || e.ctx.dead || e.activeGen !== e.gen)", "        if (false)"],
  ["h", "H18 a subscription disposed twice", "                            if (gone)\n                                return;", ""],
  ["h", "H19 the daemon code passed on unchecked", 'DAEMON_CODES.includes(result.code) ? result.code : "E_INTERNAL"', "result.code"],
  ["h", "H20 a raw rejection reaches the module", "}, () => {\n                        throw ctx.dead ? refusedDead() : new DaemonError(\"E_INTERNAL\");", "}, (reason) => {\n                        throw ctx.dead ? refusedDead() : reason;"],
  ["h", "H21 an unfrozen ui accepted", "        if (!Object.isFrozen(ports.ui))", "        if (false)"],
  ["h", "H22 bind_missing not reported at activation", "        if (declaredAll.some((k) => !ctx.bound.has(k)))", "        if (false)"],
  ["h", "H23 a pair of non-strings checked by conversion", '                    if (typeof contract !== "string" || typeof method !== "string")', "                    if (false)"],
  ["h", "H24 params sent as given", "this.ports.send(contract, method, data, ctx.abort.signal, manifest.id)", "this.ports.send(contract, method, params, ctx.abort.signal, manifest.id)"],
  ["h", "H25 params not checked", "                    const data = readData(params);", "                    const data = params;"],
  ["h", "H26 a reply passed by identity", "                            const copy = readData(result.value);", "                            const copy = result.value;"],
  ["h", "H27 an event shared by identity", "                            const copy = readData(event);", "                            const copy = event;"],
  ["h", "H28 a core registry's refusal passed on", '                        throw new ModuleError("contribution_collision"); //', "                        throw Error(\"dup secret\"); //"],
  ["h", "H29 ui frozen at the top only", "        deepFreezeAll(ports.ui);", ""],
  ["h", "H30 no activate bound", '            if (won === "timeout") {', '            if (false) {'],
  ["h", "H31 no handler bound", 'resolve("intent_timeout"), this.handlerMs)', 'resolve("intent_timeout"), this.handlerMs * 1000)'],
  ["h", "H32 a switch-off does not answer a pending use", '            e.activation?.settle(e.failed ?? "module_disabled");', ""],
  ["h", "H33 a switch-off does not end a pending handler wait", ', ctx.retired.then(() => "module_disabled")]', "]"],
  ["h", "H34 a failure reported each time", "        if (e.failed === undefined)\n", "        if (true)\n"],
  ["h", "H35 a retired context's dispatch goes through", '(ctx.dead ? Promise.resolve("module_disabled") : this.dispatch(intent, payload))', "this.dispatch(intent, payload)"],
  ["h", "H36 a send rejected after death gives E_INTERNAL", 'throw ctx.dead ? refusedDead() : new DaemonError("E_INTERNAL");', 'throw new DaemonError("E_INTERNAL");'],
  ["h", "H37 the latched failure overwritten", "        e.failed ??= code;", "        e.failed = code;", "the only failure codes are load_failed and activate_failed, and a module whose load failed never activates, so a second failure always carries the code already latched"],
  ["h", "H38 a failed handler not skipped", "handlers.find((h) => h.e.enabled && h.e.failed === undefined)", "handlers.find((h) => h.e.enabled)"],
  ["h", "H16 the payload reader skipped", "        const read = readIntentPayload(intent, payload);", "        const read = { ok: true, payload: { ...payload, intent } };"],
  // Intent payloads (section 8).
  ["i", "I1 dot segments allowed", 's !== "" && s !== "." && s !== ".."', 's !== ""'],
  ["i", "I2 backslashes allowed", 'value.includes("\\\\") || ', ""],
  ["i", "I3 the path limit in code units", "    if (value.length > MAX_PATH_BYTES || new TextEncoder().encode(value).length > MAX_PATH_BYTES)", "    if (value.length > MAX_PATH_BYTES)"],
  ["i", "I4 no line range", " || line < 1 || line > MAX_LINE))", " || line < 0))"],
  ["i", "I5 undefined as a value allowed", "            if (Object.hasOwn(p, k) && p[k] === undefined)", "            if (false)", "each optional payload key (line, fileId, terminalId) has its own type check, which refuses undefined with the same code; the explicit undefined check states the rule but no value reaches past it"],
  // The module pins (section 11).
  ["l", "L1 the module import list widened", '    } else if (MODULE_IMPORTS.includes(spec) || (!inSrc && spec.startsWith("node:"))) {', "    } else if (true) {"],
  ["l", "L2 protocol values allowed", "      if (!typeOnly) flag(n, `${spec} only as types (import type)`);", ""],
  ["l", "L3 a relative import may leave the module", "      if (!target.startsWith(home)) flag(", "      if (false) flag("],
  ["l", "L4 the loader need not match its manifest", " || target !== `@axis/${pkg}` ||", " ||"],
  ["l", "L5 computed import() allowed", '      if (spec === undefined || n.arguments.length !== 1) flag(n, "import() with a computed specifier");', ""],
  ["l", "L6 source pairs need not equal the manifest's", "  if (missing.length > 0 || extra.length > 0) out.push(", "  if (false) out.push("],
  ["l", "L7 eager module edges not reported", "    if (isModule(at) && !(isManifest(at) && (inputs[at]?.imports ?? []).length === 0)) eager.add(at);", ""],
  ["l", "L8 the walk follows dynamic edges", '    for (const i of inputs[at]?.imports ?? []) if (i.kind !== "dynamic-import" && i.external !== true) stack.push(i.path);', "    for (const i of inputs[at]?.imports ?? []) if (i.external !== true) stack.push(i.path);"],
  ["l", "L9 a loader outside the table allowed", " && from !== table) dynamicFrom.add(from);", ") dynamicFrom.add(from);"],
  ["l", "L10 an unlisted module directory passes", "unlisted: onDisk.filter((n) => !listed.has(n)).sort()", "unlisted: []"],
  ["l", "L11 other code in the module table", '    flag(s, "the module table holds its imports and `MODULES` only");', ""],
  ["l", "L12 the manifest file may hold any statement", '    flag(s, "a manifest file holds a type-only @axis/shell-sdk import and `export const manifest` only");', ""],
  ["l", "L13 bracket access to request allowed", '      if (ts.isElementAccessExpression(n)) flag(n, "a bracket member access (request is called by name only)");', '      if (ts.isElementAccessExpression(n)) void 0;'],
  ["l", "L22 loaders and reflection allowed in a module", '["require", "eval", "Function", "Reflect"].includes(n.text)', "[].includes(n.text)"],
  ["l", "L16 the manifest exemption ignores the manifest's own imports", " && (inputs[at]?.imports ?? []).length === 0)) eager.add(at);", ")) eager.add(at);"],
  ["l", "L17 a manifest imported outside the table allowed", 'isManifest(i.path) && from !== table && !isModule(from)) dynamicFrom.add(from);', 'false) dynamicFrom.add(from);'],
  ["l", "L18 package exports not checked", '!== JSON.stringify([".", "./manifest"]))', '!== JSON.stringify(Object.keys(exp)))'],
  ["l", "L19 daemon aliases allowed", '      if (!ok) flag(n, "daemon used other than as daemon.request(...)");', ""],
  ["l", "L20 JSX pragmas allowed", "  if (/@jsx(ImportSource|Runtime|Frag)?\\b/.test(text)) out.push(", "  if (false) out.push("],
  ["l", "L21 a non-exported or let table", "    if (exportedConst && decl", "    if (decl"],
  ["p", "L14 module packages under the renderer rules only", "  if (MODULE_PACKAGE.test(pkg)) {", "  if (false) {"],
  // L15 is an ordinary mutant: the files module made MODULE_PACKAGES non-empty, so leaving it out drops a real root.
  ["t", "L15 module packages left out of the walk", "[...RENDERER_PACKAGES, ...MODULE_PACKAGES]", "[...RENDERER_PACKAGES]"],
];
runMutants({ root, files: F, tests: T, mutants: M });
