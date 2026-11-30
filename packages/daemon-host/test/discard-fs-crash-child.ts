// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A child that discards one file and is killed (SIGKILL) at a named point of the anchored replace (discard-fs-crash.test.ts).
import { createDiscardFs } from "../src/bindings/discard-fs.js";
import { FilesCallLimit } from "../src/bindings/files-admission.js";
import { hooked } from "./discard-fs-rig.js";

const [spec, point] = process.argv.slice(2) as [string, "temp-write" | "before-rename" | "after-rename"];
const { project, wt, path, plan } = JSON.parse(spec) as { project: { path: string; commonDir: string; gitDirId: string }; wt: string; path: string; plan: string };
const die = (): never => {
  process.kill(process.pid, "SIGKILL");
  throw new Error("unreachable");
};
const fs = hooked({
  ...(point === "temp-write" ? { onTempWrite: die } : {}),
  ...(point === "before-rename" ? { beforeRename: die } : {}),
  ...(point === "after-rename" ? { afterRename: die } : {}),
});
const journal = { getProject: (id: string) => (id === "p" ? project : undefined), getWorkspace: (id: string) => (id === "w" ? { projectId: "p", worktreePath: wt, state: "READY" } : undefined) };
const d = createDiscardFs({ journal, limit: new FilesCallLimit(), platform: "linux", maxFileBytes: 1 << 20, fs });
await d.withWorkspace("w", new AbortController().signal, async (c) => {
  const [f] = await d.intake(c, [path]);
  process.stdout.write("intake\n");
  return d.replace(c, f as never, Buffer.from(plan));
});
process.stdout.write("finished\n");
