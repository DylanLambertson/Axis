// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-4b fence (scripts/code-oss/worker-rules.mjs): what may be taken from node:worker_threads, and how node:sqlite may be
// opened. The one worker exception is keyed by package AND path below src/, allows one name per file, and in the client
// only one fixed Worker construction, from a string path built of the client's own directory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { scanModules as astScan, unsafeForms as astForms } from "../../scripts/code-oss/stage-ast.mjs";
import * as scan from "../../scripts/code-oss/stage-scan.mjs";
import { LOADER_BUILTINS } from "../../scripts/code-oss/stage-scan.mjs";
import { hostViolation } from "../packages/imports-rules.mjs";

const bad = (src, pkg, pkgRel) => astForms(src, "x.ts", { pkg, pkgRel, shipped: true });
const IMPORTS = 'import { join } from "node:path";\nimport { Worker } from "node:worker_threads";\n';
const CTOR = 'new Worker(join(import.meta.dirname, "store-worker.js"), { resourceLimits: { maxOldGenerationSizeMb: 64 }, env: {}, argv: [], stdin: false, name: "store" })';
const START = `${IMPORTS}const w = ${CTOR};\nvoid w;\n`;
const PARENT = 'import { parentPort } from "node:worker_threads";\nparentPort?.on("message", () => undefined);\n';
const client = (src) => bad(src, "backup-store", "src/client.ts");

test("the client may start its one worker and the worker may take parentPort; MessageChannel stays allowed everywhere", () => {
  assert.deepEqual(client(START), []);
  assert.deepEqual(bad(PARENT, "backup-store", "src/store-worker.ts"), []);
  assert.deepEqual(bad('import { MessageChannel, type MessagePort } from "node:worker_threads";\n', "daemon", "src/transport.ts"), []);
});

test("the exception is keyed by package and exact path: every other file, package or spelling is refused", () => {
  const places = [
    ["backup-store", "src/other.ts"], ["backup-store", "src/Client.ts"], ["backup-store", "src/client.tsx"], ["backup-store", "src/client.ts.d.ts"],
    ["backup-store", "src/../src/client.ts"], ["backup-store", "src/sub/client.ts"], ["backup-store", "test/client.ts"], ["backup-store", "client.ts"],
    ["daemon-host", "src/client.ts"], ["daemon", "src/client.ts"], ["broker", "src/client.ts"], ["backup-store-x", "src/client.ts"], ["backup", "src/client.ts"],
  ];
  for (const [pkg, rel] of places) assert.ok(bad(START, pkg, rel).some((m) => /only MessageChannel and MessagePort/.test(m)), `${pkg}/${rel}`);
  for (const [pkg, rel] of [["backup-store", "src/client.ts"], ["backup-store", "src/other.ts"], ["daemon", "src/x.ts"]]) assert.ok(bad(PARENT, pkg, rel).length > 0, `parentPort in ${pkg}/${rel}`);
  // The staging hook passes the repository path, the staged-tree check the staged path: both reach the same key.
  assert.deepEqual(astForms(START, "packages/backup-store/src/client.ts", { pkg: "backup-store", shipped: true }), []);
  assert.deepEqual(astForms(START, "backup-store/client.ts", { pkg: "backup-store", shipped: true }), []);
  for (const file of ["packages/backup-store/src/other.ts", "backup-store/sub/client.ts", "packages/backup-store/test/client.ts"]) assert.ok(astForms(START, file, { pkg: "backup-store", shipped: true }).length > 0, file);
});

test("an allow-list of names: nothing else from node:worker_threads, no alias, and never the whole module", () => {
  assert.ok(client('import { join } from "node:path";\nimport type { Worker } from "node:worker_threads";\n').length > 0, "a type-only import clause is not the client's Worker");
  for (const name of ["workerData", "isMainThread", "threadId", "receiveMessageOnPort", "SHARE_ENV", "Worker as W", "parentPort as p", "type Worker"]) {
    for (const rel of ["src/client.ts", "src/store-worker.ts"]) assert.ok(bad(`import { ${name} } from "node:worker_threads";\n`, "backup-store", rel).length > 0, `${name} in ${rel}`);
  }
  assert.ok(bad('import { Worker } from "node:worker_threads";\n', "backup-store", "src/store-worker.ts").length > 0, "Worker in the worker");
  assert.ok(bad('import { parentPort } from "node:worker_threads";\n', "backup-store", "src/client.ts").length > 0, "parentPort in the client");
  for (const form of ['import * as w from "node:worker_threads";\n', 'import w from "node:worker_threads";\n', 'const w = await import("node:worker_threads");\n', 'export { Worker } from "node:worker_threads";\n']) {
    assert.ok(client(form).length > 0, form);
  }
  for (const [pkg, rel] of [["backup-store", "src/a.ts"], ["backup-store", "src/store-worker.ts"], ["daemon", "src/a.ts"], ["broker", "src/a.ts"]]) {
    assert.ok(bad('import wt = require("node:worker_threads");\nvoid wt;\n', pkg, rel).some((m) => /import = require/.test(m)), `${pkg}/${rel}`);
  }
});

test("in the client, Worker is used only as the one construction of the fixed string path", () => {
  const uses = [
    'new Worker(join(import.meta.dirname, "store-worker.js"), { eval: true });',
    'new Worker(join(import.meta.dirname, "store-worker.js"), { execArgv: [] });',
    'new Worker(join(import.meta.dirname, "store-worker.js"), { workerData: { path: "/x" } });',
    'new Worker(join(import.meta.dirname, "store-worker.js"), { ...opts });',
    'new Worker(join(import.meta.dirname, "store-worker.js"), { ["eval"]: true });',
    'new Worker(join(import.meta.dirname, "store-worker.js"), opts);',
    'new Worker(join(import.meta.dirname, "store-worker.js"));',
    'new Worker("./store-worker.js", {});',
    'new Worker(new URL("./store-worker.js", import.meta.url), {});',
    'new Worker("data:text/javascript,1", {});',
    'new Worker(join(import.meta.dirname, "other.js"), {});',
    'new Worker(join(import.meta.dirname, "../evil/store-worker.js"), {});',
    'new Worker(join(import.meta.filename, "store-worker.js"), {});',
    'new Worker(join(dir, "store-worker.js"), {});',
    'new Worker(join(import.meta.dirname, name), {});',
    'new Worker(join(import.meta.dirname, "store-worker.js", "x"), {});',
    'const W = Worker;',
    'f(Worker);',
    'type T = typeof Worker;',
    'let w: Worker | undefined;',
    `${CTOR}; ${CTOR};`,
  ];
  for (const use of uses) assert.ok(client(`${IMPORTS}${use}\n`).length > 0, use);
});

test("in the client, import.meta and join appear only in the worker's path: no write, no alias, no other use", () => {
  const forms = [
    'import.meta.url = "file:///tmp/evil/";', "(import.meta.url) = 'x';", "(import.meta.url as string) = 'x';", "import.meta.url! = 'x';",
    "for (import.meta.url of ['x']) break;", "for (import.meta.url in {}) break;", "({ a: (import.meta.url) } = { a: 'x' });", "({ ...import.meta.url } = {});",
    "const d = import.meta.dirname;", "void import.meta.url;",
    "const j = join;", "join('a', 'b');", "const join2 = (a: string) => join(a);",
    // A shadowed binding never stands in for the named imports.
    "function f(join: (...a: string[]) => string) { return join; }", "const { join } = { join: () => 'data:,1' };", "function g(Worker: unknown) { return Worker; }", "class Worker {}",
  ];
  for (const f of forms) assert.ok(client(`${IMPORTS}${f}\n${CTOR};\n`).length > 0, f);
  for (const imp of ['import { join as j } from "node:path";\n', 'import * as path from "node:path";\n', 'import path from "node:path";\n', 'import type { join } from "node:path";\n']) {
    assert.ok(client(`${imp}import { Worker } from "node:worker_threads";\n${CTOR};\n`).length > 0, imp);
  }
});

test("node:sqlite is opened only without extension loading, in every shipped file", () => {
  const imp = 'import { DatabaseSync } from "node:sqlite";\n';
  assert.deepEqual(bad(`${imp}new DatabaseSync(":memory:");\nnew DatabaseSync(":memory:", { readOnly: true, timeout: 10 });\n`, "audit", "src/db.ts"), []);
  assert.deepEqual(bad('import type { DatabaseSync } from "node:sqlite";\nexport type { DatabaseSync };\nlet d: DatabaseSync | undefined;\nvoid d;\n', "audit", "src/x.ts"), []);
  assert.deepEqual(bad('import type { DatabaseSync } from "node:sqlite";\nexport class Y implements Pick<DatabaseSync, "close"> { close(): void {} }\n', "audit", "src/x.ts"), [], "implements is a type");
  const forms = [
    `${imp}new DatabaseSync(":memory:", { allowExtension: true });`,
    `${imp}new DatabaseSync(":memory:", Object.fromEntries([["allow".concat("Extension"), true]]));`,
    `${imp}new DatabaseSync(":memory:", opts);`,
    `${imp}new DatabaseSync(":memory:", { ...opts });`,
    `${imp}const D = DatabaseSync;`,
    `${imp}Reflect.construct(DatabaseSync, [":memory:", { allowExtension: true }]);`,
    `${imp}export { DatabaseSync };`,
    'import { DatabaseSync as D } from "node:sqlite";\nnew D(":memory:");',
    'import * as s from "node:sqlite";\nnew s.DatabaseSync(":memory:");',
    'const s = await import("node:sqlite");\nvoid s;',
    'import s = require("node:sqlite");\nvoid s;',
    `${imp}new DatabaseSync(":memory:").loadExtension("/x.so");`,
    `${imp}new DatabaseSync(":memory:").exec("SELECT load_extension('/x.so')");`,
    `${imp}class X extends DatabaseSync {}\nnew X(":memory:");`,
    `${imp}const X = class extends DatabaseSync {};\nvoid X;`,
    'export * from "node:sqlite";',
    'export { DatabaseSync } from "node:sqlite";',
    'export { DatabaseSync as D } from "node:sqlite";',
    `${imp}new DatabaseSync(":memory:").enableLoadExtension(true);`,
    `${imp}new DatabaseSync(...[":memory:", { allowExtension: true }] as const);`,
    `${imp}const args = [":memory:"] as const;\nnew DatabaseSync(...args);`,
    `${imp}const C = DatabaseSync<never>;\nvoid C;`,
    `${imp}new (DatabaseSync<never>)(":memory:");`,
    `${imp}const lib = "/x.so";\nnew DatabaseSync(":memory:").exec(\`SELECT LOAD_EXTENSION('\${lib}')\`);`,
  ];
  for (const f of forms) for (const pkg of ["backup-store", "daemon-host", "audit"]) assert.ok(bad(`${f}\n`, pkg, "src/x.ts").length > 0, `${pkg}: ${f}`);
});

test("the backup store loads only its listed built-ins", () => {
  for (const spec of ["node:net", "node:child_process", "node:http", "node:https", "node:dns", "node:vm", "node:os", "node:url"]) {
    assert.ok(bad(`import * as m from "${spec}";\nvoid m;\n`, "backup-store", "src/x.ts").some((m) => /backup store's built-ins/.test(m)), spec);
  }
  assert.deepEqual(bad('import { DatabaseSync } from "node:sqlite";\nvoid new DatabaseSync(":memory:");\n', "backup-store", "src/x.ts"), []);
});

test("the loader entry names exactly the daemon and the backup store, and only the daemon host imports the store", () => {
  assert.deepEqual([...(LOADER_BUILTINS.get("node:worker_threads") ?? [])].sort(), ["backup-store", "daemon"]);
  for (const pkg of ["broker", "daemon", "review", "journal", "backup-store-x"]) assert.notEqual(hostViolation(pkg, "@axis/backup-store", null, null), null, pkg);
  assert.equal(hostViolation("daemon-host", "@axis/backup-store", null, null), null);
});

test("the import lint, the staging hook and the staged-tree check share one scanner function", () => {
  assert.equal(scan.unsafeForms, astForms);
  assert.equal(scan.scanModules, astScan);
});
