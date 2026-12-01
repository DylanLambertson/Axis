// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The shared files call limit and the tier-4 release (DC-4f): a discard or a restore that finds the limit full answers
// E_BACKPRESSURE before any effect, and asks no approval (tier 2). The release, whose tier-4 approval is spent in its
// handler, must never wait on or be refused by that limit after the spend: none of its modules (nor the removal's, which
// run inside `remove`'s spend) names the discard's file system, its workspace call or the limit. A new use is a reviewed
// change to this test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../../src/discard/", import.meta.url));
const code = (f: string): string => readFileSync(SRC + f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const SPENDING = ["release.ts", "release-handler.ts", "release-content.ts", "removal.ts", "removal-recovery.ts", "removal-token.ts"];
const SLOT_WORDS = ["discard-fs", "withWorkspace", "FilesCallLimit", "files-admission", "Admission"];

test("the release and the removal never take a files call slot: nothing after a tier-4 spend waits on the limit", () => {
  for (const f of SPENDING) for (const w of SLOT_WORDS) assert.equal(new RegExp(`\\b${w}\\b`).test(code(f)), false, `${f} names ${w}`);
});

test("the probe sees an import and a call, not a comment", () => {
  const probe = (s: string, w: string): boolean => new RegExp(`\\b${w}\\b`).test(s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1"));
  assert.equal(probe('import { x } from "../bindings/discard-fs.js";', "discard-fs"), true);
  assert.equal(probe("await fs.withWorkspace(id, s, f)", "withWorkspace"), true);
  assert.equal(probe("// withWorkspace in a comment", "withWorkspace"), false);
});
