// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a PR 5a (docs/design/files-contract.md sections 3.1, 3.4, 3.5 and 3.7): entry names that are valid inside a directory
// but not at the start of a path, names that fail the path rules, the reveal sink's payload, the child-stat bound, and stat
// opening what it describes. Linux only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nodeBrokerFs, type BrokerDir, type BrokerFs } from "../src/bindings/files-fs.js";
import { createFilesAuditSink, FILES_PAYLOAD_ALLOWLIST } from "../src/handlers/files.js";
import { skip } from "./files-admission-rig.js";
import { rig } from "./files-handlers-rig.js";

const P = { projectId: "p" };
type Entry = { name: string | null; displayName: string; addressable: boolean };

test("inside a directory, names starting with - or : are sent and readable; at the root, or failing the rules, they are not", { skip }, async () => {
  const r = rig();
  mkdirSync(join(r.a.path, "c"));
  writeFileSync(join(r.a.path, "c", "-dash"), "DASH");
  writeFileSync(join(r.a.path, "c", ":colon"), "COLON");
  writeFileSync(join(r.a.path, "c", "a‮b"), "BIDI");
  writeFileSync(join(r.a.path, "-top"), "TOP");
  const inner = (await r.call("list", { target: P, path: "c" })) as { entries: Entry[] };
  const by = Object.fromEntries(inner.entries.map((e) => [e.displayName, e]));
  assert.equal(by["-dash"]?.name, "-dash");
  assert.equal(by[":colon"]?.name, ":colon");
  const bidi = inner.entries.find((e) => e.displayName.includes("\\u{202e}"));
  assert.deepEqual([bidi?.name, bidi?.addressable], [null, false], "a name that fails the path rules is shown, never sent raw");
  assert.equal(((await r.call("read", { target: P, path: "c/-dash" })) as { text: string }).text, "DASH");
  assert.equal(((await r.call("read", { target: P, path: "c/:colon" })) as { text: string }).text, "COLON");
  const top = ((await r.call("list", { target: P, path: "" })) as { entries: Entry[] }).entries.find((e) => e.displayName === "-top");
  assert.deepEqual([top?.name, top?.addressable], [null, false], "at the root the name would start the path");
  await r.drained();
});

test("the reveal sink writes one row with the target and exactly the connection and the rule, and the allow-list is those two", () => {
  assert.deepEqual(FILES_PAYLOAD_ALLOWLIST, { "files.reveal": ["connectionId", "rule"] });
  const rows: unknown[] = [];
  createFilesAuditSink({ append: (e) => void rows.push(e) }).append({ action: "files.reveal", actor: "user", target: "workspace:w1", connectionId: "c1", rule: "private-key" });
  assert.deepEqual(rows, [{ actor: "user", action: "files.reveal", target: "workspace:w1", outcome: "success", payload: { connectionId: "c1", rule: "private-key" } }]);
  assert.throws(() => createFilesAuditSink({ append: () => Promise.resolve() }).append({ action: "files.reveal", actor: "user", target: "project:p", connectionId: "c1", rule: "env-file" }), /synchronous/);
});

test("a listing stats at most 8 children at once", { skip }, async () => {
  let now = 0;
  let max = 0;
  const openDir = nodeBrokerFs.openDir as (p: string) => Promise<BrokerDir>;
  const fs: BrokerFs = {
    ...nodeBrokerFs,
    openDir: async (p) => {
      const d = await openDir(p);
      return {
        ...d, stat: () => d.stat(), fdPath: () => d.fdPath(), childBase: () => d.childBase(), names: () => d.names(), close: () => d.close(),
        lstatChild: async (raw: Buffer) => {
          max = Math.max(max, ++now);
          await new Promise((res) => setTimeout(res, 5));
          try {
            return await d.lstatChild(raw);
          } finally {
            now--;
          }
        },
      };
    },
  };
  const r = rig({ fs });
  mkdirSync(join(r.a.path, "many"));
  for (let i = 0; i < 40; i++) writeFileSync(join(r.a.path, "many", `f${i}`), "");
  await r.call("list", { target: P, path: "many" });
  assert.equal(max, 8);
  await r.drained();
});

test("stat opens a file to describe it (its after-open identity check), and never opens a special file", { skip }, async () => {
  let opens = 0;
  const r = rig({ fs: { ...nodeBrokerFs, open: (p, m) => (opens++, nodeBrokerFs.open(p, m)) } });
  await r.call("stat", { target: P, path: "f.txt" });
  assert.equal(opens, 1);
  execFileSync("mkfifo", [join(r.a.path, "pipe")]);
  await r.call("stat", { target: P, path: "pipe" });
  assert.equal(opens, 1, "the FIFO was described from its lstat only");
  await r.drained();
});
