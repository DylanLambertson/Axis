// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3p P5, level 1 (CI only, docs/design/own-shell-terminal-backend.md §9): the REAL pty entry of a staged test bundle, forked
// by an Electron main exactly as the product forks it (pty.cjs, the product's fork options), handed its control channel, and
// driven through @axis/pty-process's own client, on Electron's own Node ABI, with nothing injected. Run by main.cjs:
//
//   electron --ozone-platform=headless apps/desktop/conformance/main.cjs --stage <stage.json> --tree good|tampered|extra --expect load|refuse
//
// `--expect load` runs every named check of a working terminal (after the spawn, all of them, each failure reported);
// `--expect refuse` checks that the real loader REFUSED (the closed spawn_failed, one closed stderr line, no native module
// mapped, the process alive and exec working). Each run records which checks ran (checks.mjs LEVEL1_*), writes the record next
// to the stage, and fails if one is missing (the record proves a check RAN, not what it judged). The named rules (the version,
// the closed line, the record, the cleanup, the maps, the fds, the network, the session) are pure functions in checks.mjs with
// unit tests; the remaining comparisons (an exit code, a printed value) are inline here and run only in CI. Every wait is bounded; every shell's process group is killed in a finally, then checked gone.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { utilityForkOptions } from "@axis/desktop-main";
import { adaptMessagePort, createPtyProcessPort, PtySpawnError } from "@axis/pty-process/client";
import { LEVEL1_LOAD, LEVEL1_REFUSE, ConformanceError, checkChildFds, checkClosedLine, checkLoaded, checkNoNetwork, checkRecord, checkSession, checkVersion, finalError, gone, nativeMappings, recorder, strays } from "./checks.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = realpathSync(join(here, "..", "..", ".."));
const UNAVAILABLE = "native terminal backend unavailable";
const SHELL_ENV = { PATH: "/usr/bin:/bin", TERM: "xterm-256color", LANG: "C" };

const within = (ms, promise, what) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what}: no answer within ${ms} ms`)), ms))]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readOrNull = (f) => {
  try {
    return f();
  } catch {
    return null;
  }
};

/** One terminal with its output collected over the data port, and commands run between printed markers. */
function terminal(handle, data) {
  let out = "";
  let seq = 0;
  data.onMessage((m) => {
    if (m?.t === "data" && m.term === handle.terminalId) {
      out += m.chunk;
      data.send({ t: "ack", term: handle.terminalId, chars: m.chunk.length });
    }
  });
  const exited = new Promise((r) => handle.onExit((e) => r(e)));
  const waitFor = async (text, ms) => {
    for (const t0 = Date.now(); !out.includes(text); await sleep(20)) if (Date.now() - t0 > ms) throw new Error(`no "${text}" within ${ms} ms`);
  };
  return {
    handle,
    exited,
    waitFor,
    /** Runs `cmd` and returns what it printed. The markers are built by printf, so the terminal's echo of the line never matches. */
    async run(cmd, ms = 10_000) {
      const n = ++seq;
      const begin = `BEGIN${n}`;
      const end = `END${n}`;
      handle.write(`printf '%s%s\\n' BEG IN${n}; ${cmd}; printf '%s%s\\n' EN D${n}\n`);
      for (const t0 = Date.now(); ; await sleep(20)) {
        const b = out.lastIndexOf(`${begin}\r\n`);
        const e = b === -1 ? -1 : out.indexOf(`${end}\r\n`, b);
        if (e !== -1) return out.slice(b + begin.length + 2, e).replace(/\r\n/g, "\n").trimEnd();
        if (Date.now() - t0 > ms) throw new Error(`"${cmd}": no output within ${ms} ms`);
      }
    },
  };
}

export async function run(electron, argv) {
  const { utilityProcess, MessageChannelMain } = electron;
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
  const work = dirname(arg("--stage"));
  const { record, failed, check, soft } = recorder();
  // The ABI under test is the shipped one: the Electron running this is the pinned version.
  await check("electron-version", () => checkVersion(process.versions.electron, JSON.parse(readFileSync(join(REPO, "apps", "desktop", "package.json"), "utf8")).devDependencies.electron));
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
  const others = [];
  const handles = [];
  let port;
  let primary;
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
      handles.push(h); // tracked from the spawn: a shell whose attach or first command fails is still killed in the finally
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
      const t = terminal(h, data);
      shells.push(checkSession(await t.run("cat /proc/$$/stat")).pid);
      return t;
    };
    await check("main-maps-no-native", () => {
      const own = nativeMappings(readFileSync("/proc/self/maps", "utf8"));
      if (own.length > 0) throw new Error(`the conformance main maps ${own.join(", ")}`);
    });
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
        checkClosedLine(stderr, UNAVAILABLE, tree.root);
      });
      await check("refused-nothing-mapped", () => {
        const mapped = nativeMappings(readFileSync(`/proc/${child.pid}/maps`, "utf8"));
        if (mapped.length > 0) throw new Error(`mapped ${mapped.join(", ")}`);
      });
    } else {
      const t1 = await check("spawn", open);
      // From here every check runs and each failure is reported (the spawn above stays fatal).
      // Fatal like the spawn: nothing more is driven through a module that is not the verified one.
      await check("native-load", () => checkLoaded(readFileSync(`/proc/${child.pid}/maps`, "utf8"), tree.native, stage.inode, stage.device));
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
        const targets = readdirSync(fd).map((n) => readOrNull(() => readlinkSync(join(fd, n))));
        const table = (n) => readOrNull(() => readFileSync(`/proc/${child.pid}/net/${n}`, "utf8"));
        checkNoNetwork(targets, { unix: table("unix"), netlink: table("netlink") });
      });
      await soft("exit-code", async () => {
        t1.handle.write("exit 7\n");
        const e = await within(10_000, t1.exited, "exit");
        if (e.exitCode !== 7 || e.signal !== null) throw new Error(JSON.stringify(e));
      });
      // The group: SIGTERM reaches a background child in the shell's group; SIGKILL ends the shell.
      await soft("group-kill", async () => {
        const t2 = await open();
        const bg = Number((await t2.run("set +m; sleep 300 </dev/null >/dev/null 2>&1 & echo $!")).trim());
        others.push(bg);
        if (!(bg > 1) || gone(bg)) throw new Error(`no background child (${bg})`);
        t2.handle.kill("SIGTERM");
        for (let i = 0; i < 100 && !gone(bg); i++) await sleep(50);
        if (!gone(bg)) throw new Error("the background child survived the group's SIGTERM");
        t2.handle.kill("SIGKILL");
        const e = await within(10_000, t2.exited, "exit after SIGKILL");
        if (e.signal !== "SIGKILL") throw new Error(JSON.stringify(e));
      });
      // The input meter: a terminal in raw mode (confirmed by a sentinel the shell prints after stty) whose process reads nothing
      // (the shell exec's into sleep) fills the line discipline and the pty's buffers, so writes back up into node-pty's queue (a
      // canonical tty never pushes back: it overwrites its last byte). The service refuses input once that measured queue
      // passes its bound (1 MiB); 2.5 MiB is sent, well past it. It needs the 1.1.0 queue shape the meter reads.
      await soft("input-meter", async () => {
        const t3 = await open();
        let refused = false;
        ctl.port2.on("message", (ev) => {
          if (ev?.data?.t === "input-refused" && ev.data.term === t3.handle.terminalId) refused = true;
        });
        t3.handle.write("stty raw -echo; printf '%s%s' RAW MODE; exec sleep 60\n");
        await t3.waitFor("RAWMODE", 10_000);
        const chunk = "x".repeat(65_536);
        for (let i = 0; i < 40 && !refused; i++) {
          t3.handle.write(chunk);
          await sleep(10);
        }
        for (let i = 0; i < 100 && !refused; i++) await sleep(20);
        if (!refused) throw new Error("2.5 MiB of unread input in raw mode was never refused");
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
    checkRecord(record, expectLoad ? LEVEL1_LOAD : LEVEL1_REFUSE);
    if (failed.length > 0) throw new ConformanceError(failed.join("\n"));
    return { tree: which, loaded: expectLoad, shells: shells.length, electron: process.versions.electron, modules: process.versions.modules };
  } catch (e) {
    primary = e;
    throw e;
  } finally {
    // Each step guarded: nothing here may replace the run's first failure.
    const quietly = (f) => { try { f(); } catch { /* reported by the strays check below */ } };
    for (const h of handles) quietly(() => h.kill("SIGKILL"));
    for (const pid of shells) quietly(() => process.kill(-pid, "SIGKILL"));
    for (const pid of others) quietly(() => process.kill(pid, "SIGKILL"));
    quietly(() => port?.dispose());
    quietly(() => child.kill());
    for (let i = 0; i < 100 && exitCode === undefined; i++) await sleep(50);
    for (let i = 0; i < 40 && strays([...shells, ...others], gone).length > 0; i++) await sleep(50);
    quietly(() => writeFileSync(join(work, `level1-${which}-${expect}.json`), `${JSON.stringify(record, null, 2)}\n`));
    console.log(`conformance level 1 record: ${JSON.stringify(record)}`);
    const end = finalError(primary, strays([...shells, ...others], gone));
    if (end !== undefined) throw end;
  }
}
