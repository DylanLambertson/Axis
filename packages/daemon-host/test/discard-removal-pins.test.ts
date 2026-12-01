// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Source pins of the removal's authority (DC-4f): only the removal mints a token or names recovery, only the removal calls
// the release's removal path, and only startup recovery calls `recover`. No request handler can reach any of them.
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
const code = (f: string): string => readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const using = (pattern: RegExp): string[] => files(SRC).filter((f) => pattern.test(code(f))).map((f) => relative(SRC, f)).sort();

test("only the removal mints a token or names RECOVERY; only it calls releaseForRemoval; only recovery calls recover", () => {
  assert.deepEqual(using(/\bmintRemovalToken\b|\bendRemovalToken\b|\bRECOVERY\b/), ["discard/removal-token.ts", "discard/removal.ts"]);
  assert.deepEqual(using(/from "\.\/removal-token\.js"|from "\.\.\/discard\/removal-token\.js"/), ["discard/release.ts", "discard/removal.ts"]);
  assert.deepEqual(using(/\.releaseForRemoval\(/), ["discard/removal.ts"]);
  assert.deepEqual(using(/\bremoval\.recover\(|\brecover: \(?workspaceId/), ["discard/removal-recovery.ts", "discard/removal.ts"]);
  // release.ts takes only the authority check from the token module, never the minting.
  assert.match(readFileSync(join(SRC, "discard/release.ts"), "utf8"), /import \{ removalActor \} from "\.\/removal-token\.js";/);
});
