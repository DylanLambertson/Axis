// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3b source pin: `projects.describe` reaches the host only through the supervisor's `sendProject` (strict schema, running
// host only). Outside the host's own schema, router and controller, no source file names the message in any quote style; a second sender, such as
// a renderer bridge or a plugin path posting it, fails this test.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const ALLOWED = new Set([
  "packages/daemon-host/src/control/messages.ts", // the schema
  "packages/daemon-host/src/control/client.ts", // the host's inbound router
  "packages/daemon-host/src/projects/control.ts", // the handler
  "packages/daemon-host/src/supervisor.ts", // sendProject, the only sender
]);

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(name) && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

test("only the supervisor's sendProject (and the host's own schema, router and handler) names projects.describe", () => {
  const files = ["packages", "apps"].flatMap((d) => sources(join(REPO, d))).filter((f) => /\/src\//.test(f));
  assert.ok(files.length > 100, `the walk found the sources (${files.length})`);
  const naming = files.map((f) => relative(REPO, f)).filter((f) => /["'`]projects\.describe["'`]/.test(readFileSync(join(REPO, f), "utf8")));
  assert.deepEqual(naming.sort(), [...ALLOWED].sort());
});
