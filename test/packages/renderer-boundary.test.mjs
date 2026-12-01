// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-20 part 1: the own shell's renderer boundary pins (scripts/lint/daemon-call-rule.mjs and scripts/lint/renderer-rules.mjs
// with its R2 and R3 modules) on the real renderer-side tree. Every evasion and negative is in
// renderer-boundary-evasions.test.mjs; mutants of the rules themselves are scripts/mutation/renderer-rules.mjs. The Code OSS
// overlay keeps its own run of the daemon-call rule (test/code-oss/renderer-daemon-client.test.mjs) until OS-22.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALLOWED, scanDaemonCalls } from "../../scripts/lint/daemon-call-rule.mjs";
import { PORT_MODULES, READER_CHECKED_FIELDS, READER_TEXT_FIELDS, scanPortReach, scanReaderFields, scanSinks } from "../../scripts/lint/renderer-rules.mjs";
import { CORE, DAEMON_LAYER, FILES, MIN_FILES, MUST_SCAN, ROOTS, collect, read } from "./renderer-boundary-tree.mjs";
import { MODULE_PACKAGES, RENDERER_PACKAGES } from "./renderer-packages.mjs";

test("the walk covers every renderer package and the app's renderer, and fails loudly rather than pass vacuously", () => {
  assert.deepEqual([...ROOTS], ["packages/module-files/src", "packages/shell-core/src", "packages/shell-sdk/src", "packages/ui/src", "packages/ui-editor/src", "apps/desktop/renderer"]);
  assert.equal(ROOTS.length, RENDERER_PACKAGES.size + MODULE_PACKAGES.size + 1, "derived from RENDERER_PACKAGES and MODULE_PACKAGES");
  assert.ok(FILES.length >= MIN_FILES, `${FILES.length} files`);
  for (const f of MUST_SCAN) assert.ok(FILES.includes(f), `${f} is scanned`);
  for (const root of ROOTS) assert.ok(FILES.some((f) => f.startsWith(`${root}/`)), `${root} has sources`);
  const dir = mkdtempSync(join(tmpdir(), "axis-renderer-boundary-"));
  try {
    assert.throws(() => collect(dir, ["."], 1), /\. has no source/);
    assert.throws(() => collect(dir, ["missing"], 1), /ENOENT/);
    mkdirSync(join(dir, "a"));
    writeFileSync(join(dir, "a", "x.ts"), "export {};\n");
    assert.throws(() => collect(dir, ["a"], MIN_FILES), /scanned 1 files under a, expected at least 50/);
    assert.deepEqual(collect(dir, ["a"], 1), ["a/x.ts"]);
    for (const ext of ["js", "jsx", "mjs", "cjs", "mts", "cts"]) {
      writeFileSync(join(dir, "a", `y.${ext}`), "export {};\n");
      assert.throws(() => collect(dir, ["a"], 1), new RegExp(`a/y\\.${ext} is a kind of file the pins do not read`), ext);
      rmSync(join(dir, "a", `y.${ext}`));
    }
    for (const ext of ["d.ts", "css", "html"]) writeFileSync(join(dir, "a", `z.${ext}`), "");
    assert.deepEqual(collect(dir, ["a"], 1), ["a/x.ts"], "declarations, styles and the page are allowed and not scanned");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a file that does not parse fails every scan, never skipped", () => {
  const broken = "export const x = (a: number => a;\n";
  assert.match(scanDaemonCalls("x.ts", broken, CORE).violations.join("\n"), /x\.ts:1: does not parse/);
  assert.match(scanPortReach("x.ts", broken).join("\n"), /does not parse/);
  assert.match(scanSinks("x.tsx", "export const A = () => <a href=\"./x\">;\n").join("\n"), /does not parse/);
  assert.match(scanReaderFields("x.ts", broken).violations.join("\n"), /does not parse/);
  for (const f of FILES) assert.doesNotMatch(scanPortReach(f, read(f)).join("\n"), /does not parse/, f);
});

test("daemon calls: literal allowed pairs only, all in use, only in the shell-core daemon layer; axis.audit only through the core's .call", () => {
  assert.deepEqual([...ALLOWED], ["axis.agents list", "axis.approvals pending", "axis.approvals resolve", "axis.attention summary", "axis.audit status", "axis.cli-runs list", "axis.files list", "axis.files read", "axis.files stat", "axis.projects list", "axis.runs list", "axis.worktrees list", "axis.worktrees status"], "a new pair needs a review and this list");
  const all = { violations: [], pairs: new Set(), passThroughs: [], outside: [] };
  // A module's calls go through its context with the pairs its manifest declares; the module rule checks them
  // (checkModulePackage: the source's pairs equal the manifest's; module-boundary.test.mjs), so this walk leaves them out.
  const moduleRoots = [...MODULE_PACKAGES].map((p) => `packages/${p}/src/`);
  const moduleFiles = FILES.filter((f) => moduleRoots.some((r) => f.startsWith(r)));
  assert.ok(moduleFiles.length > 0 && moduleRoots.every((r) => moduleFiles.some((f) => f.startsWith(r))), "every module's files are in the walk, handed to the module rule");
  for (const f of FILES.filter((x) => !moduleFiles.includes(x))) {
    const r = scanDaemonCalls(f, read(f), CORE, { requireReaders: true });
    all.violations.push(...r.violations);
    r.pairs.forEach((p) => all.pairs.add(p));
    all.passThroughs.push(...r.passThroughs.map((x) => `${f}: ${x}`));
    if (r.pairs.length > 0 && !f.startsWith(DAEMON_LAYER)) all.outside.push(f);
  }
  assert.deepEqual(all.violations, []);
  assert.deepEqual([...all.pairs].sort(), [...ALLOWED], "every allowed pair is in use");
  assert.deepEqual(all.outside, [], "no daemon call outside packages/shell-core/src/daemon/");
  assert.deepEqual(all.passThroughs, [`${CORE}: contract, method, params`], "the core's request() pass-through, and nothing else");
  assert.match(read("packages/shell-core/src/daemon/axisDaemonClient.ts"), /export type AxisReadContract = 'axis\.projects' \| 'axis\.worktrees' \| 'axis\.cli-runs' \| 'axis\.approvals' \| 'axis\.agents' \| 'axis\.runs' \| 'axis\.attention' \| 'axis\.files';/, "request() cannot name axis.audit");
});

test("daemon calls: the allow-list match is exact: a prefix, a longer name, another case or another method is refused, and the list option is checked", () => {
  const API = "packages/shell-core/src/daemon/axisDaemonApi.ts";
  const base = read(API);
  for (const [contract, method] of [["axis.agents", "listX"], ["axis.agents", "lis"], ["Axis.agents", "list"], ["axis.agents", "LIST"], ["axis.agents", "create"], ["axis.runs", "start"], ["axis.attention", "summaryX"], ["axis.agents ", "list"]]) {
    const found = scanDaemonCalls(API, `${base}\nexport const near = (c: any) => c.request('${contract}', '${method}', {});\n`, CORE, { requireReaders: true }).violations;
    assert.ok(found.some((v) => v.includes(`${contract} ${method} is not on the allow-list`)), `${contract} ${method}: ${found.join("; ")}`);
  }
  assert.throws(() => scanDaemonCalls(API, "", CORE, { allowed: "axis.agents list" }), /frozen list of exact/, "a string allow-list would match substrings");
  assert.throws(() => scanDaemonCalls(API, "", CORE, { allowed: ["axis.agents list"] }), /frozen list of exact/, "an unfrozen list");
  assert.throws(() => scanDaemonCalls(API, "", CORE, { allowed: Object.freeze(["axis.agents"]) }), /frozen list of exact/, "a pair without a method");
});

/** The files among `files` that import or re-export the bridge (any relative specifier resolving to it, with or without .js). */
function bridgeImporters(files, text = read, module = PORT_MODULES[0]) {
  const target = module.replace(/\.ts$/, "");
  return files.filter((f) => {
    const dir = f.split("/").slice(0, -1).join("/");
    return [...text(f).matchAll(/\b(?:import|export)\b[^;"']*?["']([^"']+)["']|import\(\s*["']([^"']+)["']/g)].some((m) => {
      const spec = m[1] ?? m[2];
      if (!spec.startsWith(".")) return false;
      const parts = [];
      for (const s of `${dir}/${spec}`.split("/")) {
        if (s === "..") parts.pop();
        else if (s !== ".") parts.push(s);
      }
      return parts.join("/").replace(/\.(js|ts)$/, "") === target;
    });
  });
}

test("R1 and R4: no file but the one bridge reaches the preload global or a message port; none reaches the network or a navigation", () => {
  assert.deepEqual([...PORT_MODULES], ["apps/desktop/renderer/data/bridge.ts", "apps/desktop/renderer/data/handoff.ts"], "exactly the bridge and its import-free handoff module (D3): another port file needs a review");
  assert.ok(PORT_MODULES.every((f) => FILES.includes(f)), "both files exist and are walked");
  assert.deepEqual(scanPortReach(PORT_MODULES[1], read(PORT_MODULES[1])).map((f) => f.replace(/^[^:]+:\d+: /, "")), [
    "the preload's axis global",
    "the global object aliased",
    "the global object used as a value",
    "new MessageChannel",
    "postMessage",
    'a "message" listener',
  ], "the handoff's exact reach: the preload's nonce, one channel, one post, one listener on port1");
  assert.deepEqual(scanSinks(PORT_MODULES[1], read(PORT_MODULES[1])), [], "the handoff is held to R2");
  assert.deepEqual(bridgeImporters(FILES, read, PORT_MODULES[1]), ["apps/desktop/renderer/data/bridge.ts", "apps/desktop/renderer/main.tsx"], "only the entry (first) and the bridge import the handoff module");
  assert.notDeepEqual(scanPortReach(PORT_MODULES[0], read(PORT_MODULES[0])), [], "the bridge does reach the preload (so its exemption is not vacuous)");
  // The exemption is exact (OS-3.2b): what the bridge may do is this list, so a new reach (a second listener, another
  // global, a channel) fails here and needs a review.
  assert.deepEqual(scanPortReach(PORT_MODULES[0], read(PORT_MODULES[0])).map((f) => f.replace(/^[^:]+:\d+: /, "")), [
    'a "message" listener',
    "postMessage",
  ], "the bridge's exact reach: the daemon port's listener and post, in wrapPort (the preload is read through the handoff module)");
  assert.deepEqual(scanSinks(PORT_MODULES[0], read(PORT_MODULES[0])), [], "the bridge is still held to R2");
  assert.deepEqual(bridgeImporters(FILES), ["apps/desktop/renderer/main.tsx"], "only the renderer entry imports the bridge: any other importer could send main a bare request");
  assert.deepEqual(bridgeImporters(["apps/desktop/renderer/App.tsx"], () => 'import { preloadProjectClient } from "./data/bridge.js";\n'), ["apps/desktop/renderer/App.tsx"], "the importer check sees an import");
  assert.deepEqual(bridgeImporters(["apps/desktop/renderer/home/HomeScreen.tsx"], () => 'export * from "../data/bridge";\n'), ["apps/desktop/renderer/home/HomeScreen.tsx"], "and a re-export");
  assert.deepEqual(FILES.filter((f) => !PORT_MODULES.includes(f)).flatMap((f) => scanPortReach(f, read(f))), []);
});

test("R2: no HTML sink, no code from strings, no URL or handler attribute that is not a plain literal", () => {
  assert.deepEqual(FILES.flatMap((f) => scanSinks(f, read(f))), []);
});

test("R3: the daemon layer's readers pass on free text only in the pinned fields, checked values only in the pinned fields, and nothing raw", () => {
  assert.deepEqual([...READER_TEXT_FIELDS], ["baseRef", "branch", "createdAt", "displayName", "endedAt", "name", "path", "startedAt", "targetSummary", "text"], "user data and the approval summary, and a file's display name and text (OS-14a); a new one needs a review");
  assert.deepEqual([...READER_CHECKED_FIELDS], ["agentId", "baseSha", "epoch", "exitCode", "expiresAt", "head", "headSeq", "reason", "resumed", "runId", "seq", "stalled", "state", "sub", "subscriptionId", "window", "workspaceId"], "a new checked field needs a review of its check");
  const all = { violations: [], text: new Set(), checked: new Set() };
  for (const f of FILES.filter((f) => f.startsWith(DAEMON_LAYER))) {
    const r = scanReaderFields(f, read(f));
    all.violations.push(...r.violations);
    r.text.forEach((x) => all.text.add(x));
    r.checked.forEach((x) => all.checked.add(x));
  }
  assert.deepEqual(all.violations, []);
  assert.deepEqual([...all.text].sort(), [...READER_TEXT_FIELDS]);
  assert.deepEqual([...all.checked].sort(), [...READER_CHECKED_FIELDS]);
});

test("OS-20 part 2 (OS-3.2b, D3): only the bridge holds the daemon connection; no window listener; one listener on the private port (the handoff module's) and one on the daemon port", () => {
  const bridge = read(PORT_MODULES[0]);
  const handoff = read(PORT_MODULES[1]);
  for (const [name, text] of [["bridge", bridge], ["handoff", handoff]]) assert.equal(text.match(/\bw\.addEventListener\(|\bwindow\.addEventListener\(/g), null, `${name}: no window listener: main's answers come on the private port only`);
  assert.equal(handoff.match(/\bport\.addEventListener\("message"/g)?.length, 1, "one listener on the private port (port1)");
  assert.equal(bridge.match(/\bport\.addEventListener\("message"/g)?.length, 1, "one listener on the daemon port (wrapPort)");
  assert.equal(handoff.match(/\bw\.postMessage\(/g)?.length, 1, "one window post: the handoff");
  assert.equal(bridge.match(/\b(w|window)\.postMessage\(/g), null, "the bridge posts no window message");
  // The connected client, the port client and the port: named in the shell's renderer only by the bridge (shell-core defines
  // them). The app gets the reconnecting client from the bridge as an IAxisDaemonClient; modules reach it only through the
  // host's per-module pair check. A name check, not a type check: a computed namespace access (`ns["Axis" + "..."]`) would get
  // past it; R1 and review cover that, as for every source pin here.
  const NAMES = /\b(AxisRendererPortClient|AxisReconnectingDaemonClient|IAxisRendererPort|IAxisConnectedClient|connectOnce)\b/;
  const outside = FILES.filter((f) => !f.startsWith("packages/shell-core/src/") && f !== PORT_MODULES[0] && NAMES.test(read(f)));
  assert.doesNotMatch(handoff, NAMES, "the handoff module holds no connection");
  assert.deepEqual(outside, []);
  assert.ok(NAMES.test(bridge), "the bridge does name them (the check is not vacuous)");
  assert.match(bridge, /export function preloadDaemonClient\(link: Link \| undefined\): IAxisDaemonClient \| undefined/, "the bridge's surface is the daemon client interface, not the port client");
  assert.deepEqual(FILES.filter((f) => /\bpreloadDaemonClient\b/.test(read(f))), ["apps/desktop/renderer/data/bridge.ts", "apps/desktop/renderer/main.tsx"]);
});
