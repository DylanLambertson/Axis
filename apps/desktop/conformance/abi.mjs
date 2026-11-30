// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3p P5, level 2 (CI only, docs/design/own-shell-terminal-backend.md §9): node-pty itself, on Electron's own Node ABI
// (ELECTRON_RUN_AS_NODE=1), loaded ONLY through the real entryLoader from the good staged tree, with nothing injected. It pins
// what the pty process relies on, so a level 1 failure can be told apart from a node-pty change:
//
//   ELECTRON_RUN_AS_NODE=1 electron apps/desktop/conformance/abi.mjs --stage <stage.json>
//
// - the module mapped is exactly the staged file (its inode);
// - node-pty 1.1.0's write queue is `_writeStream._writeQueue`, an Array of { buffer, offset }, and createNodePtySpawn's
//   pendingWrite and pendingEntries rise while the child reads nothing;
// - the child leads its own process group (pgid = pid); exit codes and signals are reported as the service expects.
// Every wait is bounded, and every child's group is killed in a finally, then checked gone.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createNodePtySpawn } from "@axis/pty-process";
import { entryLoader } from "../dist/tsc/pty/native-loader.js";
import { nativeList, readManifest } from "../scripts/native-stage.mjs";
import { ConformanceError, checkLoaded } from "./checks.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Gone, or a zombie (dead, not yet reaped by its parent: an interactive dash reaps only before a prompt). */
const gone = (pid) => {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return e.code === "ESRCH";
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) === "Z";
  } catch {
    return true;
  }
};
async function check(name, fn) {
  try {
    return await fn();
  } catch (e) {
    throw new ConformanceError(`FAILED check: ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
const exitOf = (child, ms) =>
  Promise.race([new Promise((r) => child.onExit((e) => r(e))), sleep(ms).then(() => { throw new Error(`no exit within ${ms} ms`); })]);

async function main() {
  const at = process.argv.indexOf("--stage");
  if (at === -1) throw new ConformanceError("abi: --stage <stage.json> is required");
  const stage = JSON.parse(readFileSync(process.argv[at + 1], "utf8"));
  const tree = stage.trees.good;
  await check("electron-abi", () => {
    const pinned = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")).devDependencies.electron;
    if (process.env.ELECTRON_RUN_AS_NODE !== "1" || process.versions.electron !== pinned) throw new Error(`Electron ${process.versions.electron} (pinned ${pinned})`);
  });
  const lines = [];
  const spawnPty = await check("load", () => entryLoader(nativeList(readManifest(stage.manifestPath), "linux-x64"), tree.out, (l) => lines.push(l)).load());
  await check("native-load", () => checkLoaded(readFileSync("/proc/self/maps", "utf8"), tree.native, stage.inode));
  const pids = [];
  const env = { PATH: "/usr/bin:/bin", TERM: "xterm-256color", HOME: dirname(process.argv[at + 1]) };
  const opts = { name: "xterm-256color", cols: 80, rows: 24, cwd: env.HOME, env, encoding: "utf8", handleFlowControl: false };
  try {
    await check("write-queue-shape", async () => {
      // Raw mode, so the unread input backs up into node-pty's queue (a canonical tty never pushes back).
      const pty = spawnPty("/bin/sh", ["-c", "stty raw -echo; exec sleep 30"], opts);
      pids.push(pty.pid);
      await sleep(300);
      const q = pty._writeStream?._writeQueue;
      if (!Array.isArray(q)) throw new Error("no _writeStream._writeQueue array");
      for (let i = 0; i < 16; i++) pty.write("y".repeat(65_536));
      await sleep(200);
      const e = pty._writeStream._writeQueue[0];
      if (pty._writeStream._writeQueue.length === 0 || !(e?.buffer instanceof Uint8Array) || typeof e.offset !== "number") throw new Error(`queue ${pty._writeStream._writeQueue.length}, entry ${JSON.stringify(Object.keys(e ?? {}))}`);
      pty.kill("SIGKILL");
    });
    const spawn = createNodePtySpawn(spawnPty, "linux");
    await check("meter-and-group", async () => {
      const child = spawn({ argv: ["/bin/sh", "-c", "stty raw -echo; exec sleep 30"], cwd: env.HOME, env, cols: 80, rows: 24 });
      pids.push(child.pid);
      await sleep(300);
      if (child.group.kind !== "pgid" || child.group.pgid !== child.pid) throw new Error(JSON.stringify(child.group));
      const before = child.pendingWrite();
      for (let i = 0; i < 16; i++) child.write("z".repeat(65_536));
      await sleep(200);
      if (!(child.pendingWrite() > before && child.pendingEntries() > 0)) throw new Error(`pending ${child.pendingWrite()} bytes, ${child.pendingEntries()} entries`);
      process.kill(-child.pid, "SIGKILL");
      const e = await exitOf(child, 10_000);
      if (e.signal !== "SIGKILL") throw new Error(JSON.stringify(e));
    });
    await check("exit-code", async () => {
      const child = spawn({ argv: ["/bin/sh", "-c", "exit 5"], cwd: env.HOME, env, cols: 80, rows: 24 });
      pids.push(child.pid);
      const e = await exitOf(child, 10_000);
      if (e.exitCode !== 5 || e.signal !== null) throw new Error(JSON.stringify(e));
    });
    await check("no-loader-line", () => {
      if (lines.length > 0) throw new Error(lines.join("; "));
    });
    return { modules: process.versions.modules, electron: process.versions.electron, children: pids.length };
  } finally {
    for (const pid of pids) { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } }
    for (let i = 0; i < 100 && pids.some((p) => !gone(p)); i++) await sleep(50);
    const left = pids.filter((p) => !gone(p));
    if (left.length > 0) throw new ConformanceError(`FAILED check: cleanup: processes left ${left.join(", ")}`);
  }
}

main().then(
  (r) => {
    console.log(`conformance level 2: ${JSON.stringify(r)}`);
    process.exit(0);
  },
  (e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  },
);
