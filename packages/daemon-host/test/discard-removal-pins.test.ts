// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Pins of the removal's authority (DC-4f). The capabilities are made unreachable by STRUCTURE, and the pins keep it so:
// - the object a removal request gets (`createDiscardRemoval`) carries exactly busy, counts and erase: no recovery (runtime);
// - recovery comes from a separate factory (`createRemovalRecovery`), and the token and `RECOVERY` from their own module;
// - each of those unique names, in ANY syntactic form (a call, a property, a bracket string, destructuring), appears in the
//   code of exactly the files listed here; a new user is a reviewed change to this list.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../../src", import.meta.url));
const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
  const p = join(dir, n);
  return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
});
/** The file's code without its comments (a doc comment may name what the code must not use). */
const code = (f: string): string => readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const users = (word: string): string[] => files(SRC).filter((f) => new RegExp(`\\b${word}\\b`).test(code(f))).map((f) => relative(SRC, f)).sort();

const PINS: Readonly<Record<string, readonly string[]>> = {
  // The two capabilities' factories: their module and the host's one composition (DC-4f), which hands the request's to
  // `remove` and gives recovery's only to `recoverRemovals` at start.
  createDiscardRemoval: ["compose-discard.ts", "discard/removal.ts"],
  createRemovalRecovery: ["compose-discard.ts", "discard/removal.ts"],
  // The token and recovery's authority: minted, ended and named only by the removal.
  mintRemovalToken: ["discard/removal-token.ts", "discard/removal.ts"],
  endRemovalToken: ["discard/removal-token.ts", "discard/removal.ts"],
  RECOVERY: ["discard/removal-token.ts", "discard/removal.ts"],
  // The release's removal path: called only by the removal; its authority check read only by the release.
  releaseForRemoval: ["discard/release.ts", "discard/removal.ts"],
  removalActor: ["discard/release.ts", "discard/removal-token.ts"],
  // Recovery runs only from the composition's start (before ready), never from a request.
  recoverRemovals: ["compose-discard.ts", "discard/removal-recovery.ts"],
  // The positive proof that git's removal is done: its module, remove, remove's hook, and recovery (which gets it injected
  // by the composition: the binding exposes it, registerServing passes it, compose-discard gives it to recovery).
  gitRemovalDone: ["bindings/worktrees.ts", "compose-discard.ts", "compose-serving.ts", "discard/removal-recovery.ts", "worktrees/hooks.ts", "worktrees/removal-proof.ts", "worktrees/service.ts"],
};

test("each authority name appears, in any form, in the code of exactly its listed files", () => {
  for (const [word, expected] of Object.entries(PINS)) assert.deepEqual(users(word), [...expected].sort(), word);
  // The module itself is imported only by the removal and the release (any spelling of its path).
  assert.deepEqual(users("removal-token"), ["discard/release.ts", "discard/removal.ts"]);
});

test("the request's capability carries no recovery; recovery's carries nothing but recover", async () => {
  const { createDiscardRemoval, createRemovalRecovery } = await import("../src/discard/removal.js");
  const deps = { journal: { discardReads: {} }, settlement: {}, release: {}, running: { has: () => false } } as never;
  const removal = createDiscardRemoval(deps);
  assert.deepEqual(Object.keys(removal).sort(), ["busy", "counts", "erase"]);
  assert.equal("recover" in removal, false);
  assert.equal(Object.isFrozen(removal), true);
  assert.deepEqual(Object.keys(createRemovalRecovery(deps)), ["recover"]);
});

test("the word pins see every syntactic form, not only a call", () => {
  const probe = (snippet: string, word: string): boolean => new RegExp(`\\b${word}\\b`).test(snippet.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1"));
  for (const s of ["x.releaseForRemoval(op, a)", "x[\"releaseForRemoval\"](op)", "const { releaseForRemoval } = x", "const f = x.releaseForRemoval"]) assert.equal(probe(s, "releaseForRemoval"), true, s);
  assert.equal(probe("// releaseForRemoval in a comment", "releaseForRemoval"), false);
});
