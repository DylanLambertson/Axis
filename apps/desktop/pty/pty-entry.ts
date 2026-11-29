// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The pty process's entry, bundled as dist/app/pty-entry.cjs and loaded by pty.cjs only after its SIGUSR1 guard is installed
// (OS-3.1). The terminal backend is OS-3p: while `__AXIS_NATIVE_TERMINAL__` is false (every build until P6) every spawn REFUSES
// ("no terminal backend"), which the entry answers as a failed spawn (fail closed), and the loader's code is not in the bundle.
// On, node-pty is loaded at the first spawn, only from the staged copy beside this file and only after the loader verified it
// against the list bundled at build time (`__AXIS_NATIVE_LIST__`, from the manifest). The daemon needs only this process's
// control hand-over to reach ready.
import { createRequire } from "node:module";
import { join } from "node:path";
import { runPtyEntry } from "@axis/pty-process";
import { createNativeLoader, type NativeList } from "./native-loader.js";
import { refusedSpawn, terminalSpawn } from "./pty-spawn.js";

declare const __AXIS_NATIVE_TERMINAL__: boolean;
declare const __AXIS_NATIVE_LIST__: NativeList;

type Deps = Parameters<typeof runPtyEntry>[0];
const stderr = (line: string): void => void process.stderr.write(`${line}\n`);
runPtyEntry({
  parentPort: (process as unknown as { parentPort?: Deps["parentPort"] }).parentPort,
  process: process as unknown as Deps["process"],
  env: { ...process.env },
  execArgv: process.execArgv,
  platform: process.platform,
  spawn: __AXIS_NATIVE_TERMINAL__
    ? terminalSpawn(true, () =>
        createNativeLoader({ list: __AXIS_NATIVE_LIST__, root: join(__dirname, "native", "node-pty"), platform: process.platform, arch: process.arch, uid: process.getuid?.() ?? -1, requireFrom: createRequire, stderr }),
      )
    : refusedSpawn,
  stderr,
});
