// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3p P5, level 1 (CI only, docs/design/own-shell-terminal-backend.md §9): the REAL pty entry of a staged test bundle, forked
// by an Electron main exactly as the product forks it (pty.cjs, the product's fork options), handed its control channel, and
// driven through @axis/pty-process's own client, on Electron's own Node ABI, with nothing injected. Run by main.cjs:
//
//   electron --ozone-platform=headless apps/desktop/conformance/main.cjs --stage <stage.json> --tree good|tampered|extra --expect load|refuse
//
// `--expect load` runs every named check of a working terminal; `--expect refuse` checks that the real loader REFUSED (the closed
// spawn_failed, one closed stderr line, no native module mapped, the process alive and exec working). A failure prints
// "FAILED check: <name>". The vacuity step runs the tampered tree with `--expect load`, which must fail at "spawn".
// Every wait is bounded, and every shell's process group is killed in a finally, then checked gone.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { utilityForkOptions } from "@axis/desktop-main";
import { adaptMessagePort, createPtyProcessPort, PtySpawnError } from "@axis/pty-process/client";
import { ConformanceError, checkChildFds, checkLoaded, checkNoNetwork, checkSession, nativeMappings } from "./checks.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = realpathSync(join(here, "..", "..", ".."));
const UNAVAILABLE = "native terminal backend unavailable";
const SHELL_ENV = { PATH: "/usr/bin:/bin", TERM: "xterm-256color", LANG: "C" };

async function check(name, fn) {
  try {
    return await fn();
  } catch (e) {
    throw new ConformanceError(`FAILED check: ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
/** After the spawn, every check runs and each failure is kept, so one run reports them all (the spawn itself stays fatal). */
function softChecks() {
  const failed = [];
  return {
    failed,
    async soft(name, fn) {
      try {
        await check(name, fn);
      } catch (e) {
        failed.push(e.message);
      }
    },
  };
}
const within = (ms, promise, what) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what}: no answer within ${ms} ms`)), ms))]);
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

/** One terminal with its output collected over the data port, and commands run between printed markers. */
function terminal(handle, data, conn) {
  let out = "";
  let seq = 0;
  data.onMessage((m) => {
    if (m?.t === "data" && m.term === handle.terminalId) {
      out += m.chunk;
      data.send({ t: "ack", term: handle.terminalId, chars: m.chunk.length });
    }
  });
  const exited = new Promise((r) => handle.onExit((e) => r(e)));
  return {
    handle,
    exited,
    conn,
    output: () => out,
    /** Runs `cmd` and returns what it printed. The markers are built by printf, so the terminal's echo of the line never matches. */
    async run(cmd, ms = 10_000) {
      const n = ++seq;
      const begin = `BEGIN${n}`;
      const end = `END${n}`;
      handle.write(`printf '%s%s\\n' BEG IN${n}; ${cmd}; printf '%s%s\\n' EN D${n}\n`);
      const t0 = Date.now();
      for (;;) {
        const b = out.lastIndexOf(`${begin}\r\n`);
        const e = b === -1 ? -1 : out.indexOf(`${end}\r\n`, b);
        if (e !== -1) return out.slice(b + begin.length + 2, e).replace(/\r\n/g, "\n").trimEnd();
        if (Date.now() - t0 > ms) throw new Error(`"${cmd}": no output within ${ms} ms`);
        await sleep(20);
      }
    },
  };
}

export async function run(electron, argv) {
  const { app, utilityProcess, MessageChannelMain } = electron;
  const arg = (flag) => {
    const i = argv.indexOf(flag);
    if (i === -1 || argv[i + 1] === undefined) throw new ConformanceError(`level1: ${flag} is required`);
    return argv[i + 1];
  };
  const stage = JSON.parse(readFileSync(arg("--stage"), "utf8"));
  const which = arg("--tree");
  const tree = stage.trees[which];
  if (tree === undefined) throw new ConformanceError(`level1: no tree ${which}`);
  const expect = arg("--expect");
  if (expect !== "load" && expect !== "refuse") throw new ConformanceError("level1: --expect is load or refuse");
  const expectLoad = expect === "load";
  // The ABI under test is the shipped one: the Electron running this is the pinned version.
  await check("electron-version", () => {
    const pinned = JSON.parse(readFileSync(join(REPO, "apps", "desktop", "package.json"), "utf8")).devDependencies.electron;
    if (process.versions.electron !== pinned) throw new Error(`Electron ${process.versions.electron}, pinned ${pinned}`);
  });
  void app;
  const work = dirname(arg("--stage"));
  const scratch = mkdtempSync(join(work, `pty-scratch-${which}-`)); // a new 0700 directory per run
  const git = realpathSync(execFileSync("/usr/bin/which", ["git"], { encoding: "utf8" }).trim());
  const env = { ...SHELL_ENV, HOME: work, AXIS_PTY_GIT: git, AXIS_PTY_SCRATCH: scratch };
  const child = utilityProcess.fork(join(tree.out, "pty.cjs"), [], utilityForkOptions("axis-pty", env, tree.out, "linux"));
  let stderr = "";
  let exitCode;
  child.stdout?.on("data", () => {});
  child.stderr?.on("data", (d) => (stderr += String(d)));
  child.on("exit", (c) => (exitCode = c));
  const shells = [];
  const strays = [];
  let port;
  try {
    // The acknowledged control hand-over (generation 1), then one data connection.
    const ctl = new MessageChannelMain();
    const dat = new MessageChannelMain();
    await check("control", async () => {
      const adopted = new Promise((r) => child.on("message", (m) => m?.type === "pty-control-adopted" && m.generation === 1 && r()));
      await within(10_000, new Promise((r) => child.once("spawn", r)), "fork");
      child.postMessage({ type: "pty-control", generation: 1 }, [ctl.port1]);
      port = createPtyProcessPort({ channel: adaptMessagePort(ctl.port2, { shape: "electron" }) });
      await within(10_000, adopted, "pty-control-adopted");
      child.postMessage({ type: "pty-control-confirmed", generation: 1 });
      child.postMessage({ type: "pty-data", conn: "conformance" }, [dat.port1]);
    });
    const data = adaptMessagePort(dat.port2, { shape: "electron" });
    const spawn = () => within(20_000, port.spawn({ runId: "conformance", argv: ["/bin/sh"], cwd: work, env: { ...SHELL_ENV, HOME: work }, cols: 80, rows: 24 }), "spawn");
    const open = async () => {
      const h = await spawn();
      port.grantTerminal(h.terminalId, "conformance");
      // The grant goes over control and the attach over data, two unordered ports: a refused attach is tried again (bounded).
      let state = "waiting";
      const sub = data.onMessage((m) => {
        if (m?.t === "attached" && m.term === h.terminalId) state = "attached";
        else if (m?.t === "refused" && state === "waiting") state = "refused";
      });
      for (let i = 0; i < 50 && state !== "attached"; i++) {
        state = "waiting";
        data.send({ t: "attach", term: h.terminalId });
        for (let j = 0; j < 40 && state === "waiting"; j++) await sleep(25);
      }
      sub.dispose();
      if (state !== "attached") throw new Error("attach: never attached");
      const t = terminal(h, data, "conformance");
      const s = checkSession(await t.run("cat /proc/$$/stat"));
      shells.push(s.pid);
      return { t, session: s };
    };
    await check("main-maps-no-native", () => {
      const own = nativeMappings(readFileSync("/proc/self/maps", "utf8"));
      if (own.length > 0) throw new Error(`the conformance main maps ${own.join(", ")}`);
    });
    const { failed, soft } = softChecks();
    if (!expectLoad) {
      // The real loader refuses: the closed answer, at once the second time, one closed line, nothing mapped, still serving.
      for (const n of [1, 2]) {
        await check(`refused-${n}`, async () => {
          const e = await spawn().then(() => undefined, (x) => x);
          if (!(e instanceof PtySpawnError) || e.code !== "spawn_failed") throw new Error(`spawn ${n}: ${e === undefined ? "succeeded" : `${e.code ?? e}`}`);
        });
      }
      await check("refused-one-closed-line", async () => {
        // stderr is a pipe, the spawn answer a port: wait (bounded) for the line before counting.
        for (let i = 0; i < 100 && !stderr.includes(UNAVAILABLE); i++) await sleep(20);
        const lines = stderr.split("\n").filter((l) => l.includes(UNAVAILABLE));
        if (lines.length !== 1 || lines[0].trim() !== UNAVAILABLE) throw new Error(`stderr: ${JSON.stringify(stderr)}`);
        if (stderr.includes("pty.node") || stderr.includes(tree.root)) throw new Error("stderr names the file");
      });
      await check("refused-nothing-mapped", () => {
        const mapped = nativeMappings(readFileSync(`/proc/${child.pid}/maps`, "utf8"));
        if (mapped.length > 0) throw new Error(`mapped ${mapped.join(", ")}`);
      });
    } else {
      const { t: t1, session } = await check("spawn", open);
      await check("native-load", () => checkLoaded(readFileSync(`/proc/${child.pid}/maps`, "utf8"), tree.native, stage.inode));
      await soft("io", async () => {
        const got = await t1.run("printf '%s-%s\\n' marker $((6*7))");
        if (got !== "marker-42") throw new Error(JSON.stringify(got));
      });
      await soft("resize", async () => {
        t1.handle.resize(100, 40);
        const got = await t1.run("stty size");
        if (got !== "40 100") throw new Error(JSON.stringify(got));
      });
      await soft("child-fds", async () => checkChildFds(await t1.run("ls -l /proc/self/fd")));
      await soft("no-network", () => {
        const fd = `/proc/${child.pid}/fd`;
        const targets = readdirSync(fd).map((n) => { try { return readlinkSync(join(fd, n)); } catch { return ""; } });
        const tables = ["tcp", "tcp6", "udp", "udp6", "raw", "raw6"].map((n) => { try { return readFileSync(`/proc/${child.pid}/net/${n}`, "utf8"); } catch { return "sl inode\n"; } });
        checkNoNetwork(targets, tables);
      });
      await soft("exit-code", async () => {
        t1.handle.write("exit 7\n");
        const e = await within(10_000, t1.exited, "exit");
        if (e.exitCode !== 7 || e.signal !== null) throw new Error(JSON.stringify(e));
      });
      void session;
      // The group: SIGTERM reaches a background child in the shell's group; SIGKILL ends the shell.
      await soft("group-kill", async () => {
        const { t: t2 } = await open();
        const bg = Number((await t2.run("set +m; sleep 300 </dev/null >/dev/null 2>&1 & echo $!")).trim());
        strays.push(bg);
        if (!(bg > 1) || gone(bg)) throw new Error(`no background child (${bg})`);
        t2.handle.kill("SIGTERM");
        for (let i = 0; i < 100 && !gone(bg); i++) await sleep(50);
        if (!gone(bg)) throw new Error("the background child survived the group's SIGTERM");
        t2.handle.kill("SIGKILL");
        const e = await within(10_000, t2.exited, "exit after SIGKILL");
        if (e.signal !== "SIGKILL") throw new Error(JSON.stringify(e));
      });
      // The input meter: a terminal in raw mode whose process reads nothing (the shell exec'd into sleep) fills the line discipline
      // and the pty's buffers, so writes back up into node-pty's queue (canonical mode never pushes back: it overwrites its last
      // byte); the service refuses input once the measured queue passes its bound (1 MiB), which needs the 1.1.0 queue shape.
      await soft("input-meter", async () => {
        const { t: t3 } = await open();
        let refused = false;
        const raw = ctl.port2;
        raw.on("message", (ev) => { if (ev?.data?.t === "input-refused" && ev.data.term === t3.handle.terminalId) refused = true; });
        t3.handle.write("stty raw -echo; exec sleep 60\n");
        await sleep(500);
        const chunk = "x".repeat(65_536);
        for (let i = 0; i < 40 && !refused; i++) {
          t3.handle.write(chunk);
          await sleep(10);
        }
        for (let i = 0; i < 100 && !refused; i++) await sleep(20);
        if (!refused) throw new Error("2.5 MiB of unread input was never refused");
        t3.handle.kill("SIGKILL");
        await within(10_000, t3.exited, "exit");
      });
    }
    await soft("exec", async () => {
      const gitDir = execFileSync(git, ["rev-parse", "--absolute-git-dir"], { cwd: REPO, encoding: "utf8" }).trim();
      const r = await within(15_000, port.exec({ argv: [git, "rev-parse", "--show-toplevel"], cwd: REPO, env: {}, timeoutMs: 5000, maxOutput: 65_536, repo: { gitDir, workTree: REPO } }), "exec");
      if (r.code !== 0 || r.stdout.trim() !== REPO) throw new Error(JSON.stringify({ code: r.code, stdout: r.stdout }));
    });
    await soft("pty-process-alive", () => {
      if (exitCode !== undefined || gone(child.pid)) throw new Error(`the pty process exited (${exitCode})`);
    });
    if (failed.length > 0) throw new ConformanceError(failed.join("\n"));
    return { tree: which, loaded: expectLoad, shells: shells.length, electron: process.versions.electron, modules: process.versions.modules };
  } finally {
    for (const pid of shells) { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } }
    for (const pid of strays) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
    port?.dispose();
    child.kill();
    for (let i = 0; i < 100 && exitCode === undefined; i++) await sleep(50);
    const left = [...shells, ...strays].filter((p) => !gone(p));
    if (left.length > 0) throw new ConformanceError(`FAILED check: cleanup: processes left ${left.join(", ")}`);
  }
}
