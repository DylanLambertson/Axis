# Own shell: the terminal backend (OS-3p)

- **Status:** proposed. Review round 1 folded (5 major, 3 minor). The build and delivery choices in §5 and §6 were decided by master-master under the owner's delegation. RR-111 (§7) is pending owner acceptance.
- **What it decides:** the pty process's terminal backend for the own shell. Slice 3.1 ships the pty process with a spawn that refuses ("no terminal backend"). OS-3p replaces that refusal with `node-pty`.
- **Related:**
  - `docs/design/own-shell-main-seam.md` (§6a lists this ticket's requirements; §3a is the hand-over the pty process runs);
  - `docs/design/pty-process.md` and `docs/design/pty-exec-node.md` (the pty service, which takes an injected `SpawnFn`);
  - `docs/design/terminal-data-broker.md` (DC-3b: the data ports, the pty process instance and its exit barrier, §4.4 and §4.5);
  - ADR 0005 D4 (the dependency policy); `docs/LICENSING.md`; `apps/desktop/scripts/notices.mjs`.
- **Facts below** were read from the registry and from the 1.1.0 tarball without running anything from it. The tarball was unpacked into an empty directory and checked against the pinned integrity; its scripts were read, not executed. Anything not verified is marked **[unverified]**.
- **DC-3c's code is merged; DC-3b's design is merged, but not its implementation.** OS-3p enables no renderer path on its own (§9).

## 1. The choice and its alternatives

| Option | What it is | For | Against |
|---|---|---|---|
| **`node-pty`** (chosen) | The pty library behind the VS Code terminal, published by Microsoft, MIT | Mature, maintained, Node-API; two runtime packages in all | A native module: a build step and prebuilt binaries to audit |
| A small helper of our own (`forkpty` in C) | A tiny process that owns the pty and talks to the pty process over a pipe | No Node ABI coupling; a few hundred lines | A separate build per OS and arch; Windows needs its own ConPTY implementation; resize, flow control and exit codes are ours to get right |
| A repackaged fork (`@lydell/node-pty`, the `*-prebuilt-multiarch` forks) | Upstream code with prebuilt binaries for more platforms, Linux among them | No compiler on Linux | Another publisher in the trust chain; the newest is a beta |
| Plain `child_process`, no pty | Pipes only | No native code | Not a terminal: no TTY, no window-size signal, no job control |

## 2. Where it lives, and the policy it meets

ADR 0005 D4 allows `packages/*` only `zod` at runtime, exact pins, a committed lockfile, and `--ignore-scripts` where install scripts are not needed. So `node-pty` is a dependency of **`apps/desktop` only**, never of a package. `@axis/pty-process` stays free of it: its entry takes an injected `SpawnFn`, and `createNodePtySpawn` adapts any `node-pty`-shaped `spawn`.

The native code runs **only in the pty utility process**. Main and the daemon never load it, and a bundle test pins that no bundle but the pty entry's references the private package (§6).

## 3. The pin and its maintenance

- **Version: `node-pty@1.1.0`**, published 2025-12-22, the newest non-prerelease (dist-tag `latest`), far past the 14-day minimum. The `1.2.0` line is still beta (`1.2.0-beta.18`, 2026-10-23), so it is not taken.
- **Integrity:** `sha512-20JqtutY6JPXTUnL0ij1uad7Qe1baT46lyolh2sSENDd4sTzKZ4nmAFkeAARDKwmlLjPx6XKRlwRUxwjOy+lUg==`, recomputed from the packed file (15,468,777 bytes, 286 entries). `npm ci` verifies it from `package-lock.json`.
- **Publisher:** `microsoft1es`; maintainers tyriar, alexr00 and microsoft1es. A registry signature is present (its presence was checked, not cryptographically revalidated); there are no provenance attestations.
- **Every new runtime package:**

| Package | Version | Licence | Install scripts (never run: §4) |
|---|---|---|---|
| `node-pty` | 1.1.0 | MIT | `install`: `node scripts/prebuild.js \|\| node-gyp rebuild`; `postinstall`: `node scripts/post-install.js` |
| `node-addon-api` | 7.1.1 (the lock pins this resolution of `^7.1.0`) | MIT | none (headers only) |

- **Advisories and known fixes** [as of 2026-11-28]: OSV exact-version queries list nothing for either package, and upstream's security page has no published advisory. That is not the absence of known defects. Upstream PR 922 (merged 2026-05-13, in `1.2.0-beta.13`) fixes a use-after-free: unsynchronised access to `ptyHandles` in `src/win/conpty.cc`. 1.1.0 still has it. It is not reachable in v1, because Windows terminals stay refused (§8). **Before any Windows enablement, repin to a reviewed release that has the fix.**
- **Who watches:** the OS-3p owner checks node-pty's releases and advisories at each dependency review, and before each of OS-21's release builds. A published advisory affecting a platform we enable, or a memory-safety fix on one, triggers an emergency repin as a reviewed commit.

## 4. What its install scripts would do, and why none of them runs

The repo installs with `npm ci --ignore-scripts`, so neither script runs:
- `scripts/prebuild.js` downloads nothing. It exits 0 when `prebuilds/<platform>-<arch>` exists, and 1 otherwise, so npm would fall back to `node-gyp rebuild`.
- `scripts/post-install.js` downloads nothing either. It cleans `build/Release` and, on Windows, copies the bundled ConPTY files.

OS-3p does what it needs itself, as an explicit, pinned build step (§5). That step is still code execution: the builder and the C++ toolchain run, so their inputs are pinned and recorded below.

## 5. The native module: the build manifest

What the tarball ships: `prebuilds/darwin-arm64` and `darwin-x64` (`pty.node`, `spawn-helper`), and the Windows prebuilds. **There is no Linux prebuild.** Every module is a Node-API build (version 8, read from the Windows binaries; the macOS one is [unverified]).

**The manifest** (`apps/desktop/native/node-pty.manifest.json`, committed). The build reads every expected value from it; a bump is a reviewed commit:
- the `node-pty` version and tarball integrity (as in the lock);
- **the Electron headers:** `node-v45.3.2-headers.tar.gz`, sha256 `34a9cbe0cb9851b657b676fef9ce3913d0bf9ff8fe29a84f405ad3836e612493`, a COMMITTED LITERAL. The build never fetches `SHASUMS256.txt` and never takes the expected hash from the download it verifies;
- **the builder:** node-gyp **12.4.0**, the copy already inside the pinned Node 24.22.1 toolchain at `lib/node_modules/npm/node_modules/node-gyp`. That tarball is checksum-verified and already the gate's trust root, and its npm runs `npm ci` today. Its bundled tree (env-paths, exponential-backoff, graceful-fs, nopt, proc-log, semver, tar, tinyglobby, undici, which) is part of that verified distribution, so nothing new enters `package-lock.json`. The manifest records the path, the version and the sha256 of its `package.json`, and the build refuses another version. It is never `npx` and never an ambient install;
- **the staged native files and their sha256** (§6), per platform:

| Platform | File | sha256 |
|---|---|---|
| darwin-arm64 | `prebuilds/darwin-arm64/pty.node` | `e6457d66f45af3facd02920a5b212164e80fe0bb758afe6e6eab1eceeba3fc9a` |
| darwin-arm64 | `prebuilds/darwin-arm64/spawn-helper` | `21c589109bca43e287df884f3c34ab888033a83927ea7d273949ac5030583f26` |
| darwin-x64 | `prebuilds/darwin-x64/pty.node` | `edab585d5c5c7bf35143a7a53b7d72652e90723b5f9635dfd55b2333f7069198` |
| darwin-x64 | `prebuilds/darwin-x64/spawn-helper` | `46a4455777c6122d7e71cd706ea4b37b19bedd297684be8b6dabb833ff2a3965` |
| linux-x64 | `build/Release/pty.node` | recorded by the first reviewed build. It is the output of the pinned inputs below; **no reproducibility claim** is made, so a rebuild that differs needs a reviewed manifest commit |

**The Linux build** (`apps/desktop/scripts/build-native.mjs`, run explicitly by the bundle and CI, never as an install script):
1. Verify the `node-pty` tarball's integrity against the manifest, and the toolchain node-gyp's version and `package.json` hash.
2. Fetch the headers from **one host only** (`electronjs.org`, its redirect target recorded), verify the sha256 against the committed literal, and unpack them into a private directory.
3. Run node-gyp with `--nodedir` pointing at that directory, with the network denied for everything else (no proxy, no npm registry, and a build-time check that nothing else was fetched). There is no native-output cache.
4. Print the C++ toolchain's versions (`make`, `g++`, `python3`) into the build log. They are a **recorded, trusted platform input**: the CI job pins the runner image (`ubuntu-24.04`), and a toolchain the runner image changes is visible in the log.
5. Fail closed on any mismatch or missing tool. There is no fallback download and no silent skip.

Tests of the build script: it refuses a wrong headers hash; it refuses another node-gyp version; it refuses a wrong tarball integrity; and the staged files are compared to the manifest list (one changed byte fails). macOS prebuilds come from the same lock-verified tarball, so the staging compares each file to the manifest; no build runs there.

`@electron/rebuild` (33 more packages) and node-gyp as a dev dependency (about ten direct dependencies plus their tree) were considered and not chosen: each adds an unreviewed tree for no safety over the pinned toolchain copy.

## 6. Delivery and loading

**The layout:** a private, complete package copy, never a sibling `.node` file. The bundle stages `node-pty`'s runtime JavaScript (`package.json` and `lib/*.js`, without tests or maps) plus ONLY the approved native files for the target platform, at the upstream loader's own paths, into `dist/app/native/node-pty/`:
- Linux: `build/Release/pty.node`;
- macOS: `prebuilds/darwin-<arch>/{pty.node,spawn-helper}` (`spawn-helper` gets its execute bit, which the tarball lacks);
- Windows: nothing (§8).

node-pty's loader (`lib/utils.js`) looks in `build/Release`, `build/Debug` and `prebuilds/<platform>-<arch>`, so those paths load unchanged.

**The loader:**
- `pty-entry` loads the package ONLY by an explicit absolute path from its own directory (`createRequire(join(__dirname, "native", "node-pty", "package.json"))`). It never resolves a bare `node-pty`, and never uses `NODE_PATH` or an ancestor `node_modules`.
- **Before `require`, it checks each staged native file's sha256 against the manifest's list**, which is bundled into `pty-entry.cjs` at build time. A mismatch refuses, with the closed reason below, before any `dlopen`. This is the defence against a swapped native file in a writable development or data tree.
- The same tree is unpacked from `app.asar` in packaged builds (`asarUnpack`, OS-21).

**When it loads:** lazily, at the FIRST terminal spawn, never at the pty process's start. The signal guard is installed long before. git and forge execution, which the same process serves, never touch it.

**Failure states** (M3). The closed reason is the existing `spawn_failed`; no loader path, file name or error text is ever sent or logged beyond a closed event:

| Failure | What happens | Restart? |
|---|---|---|
| Native file absent, wrong arch, ABI rejected, hash mismatch, `require` throws | The load fails once; the result is CACHED; every later terminal spawn is refused `spawn_failed` at once; git and forge exec keep working | No. It is not a crash and not a `pty.restarted` cause. The next try is the next pty process (an app restart, or DC-3b's audited "Restart terminals") |
| `spawn-helper` missing or not executable (macOS) | That spawn fails with `spawn_failed`; later spawns try again (a transient file state is not cached) | No |
| The native code crashes the process (a signal, an abort) | A process exit: the pty supervisor's existing crash and backoff, OS-3h's re-adoption, DC-3b's same-instance accounting and its old-handle exit barrier (§4.4: no switch before the old child's own exit; a teardown timeout keeps its charges and refuses new ports) | Yes, a crash restart (`pty.restarted`, cause `crash`) |

The shell shows a terminal that could not start, with no detail. Tests inject each load failure and a kill without exit: no usable port is minted, and the instance budget is never reset early.

## 7. The native trust model, and RR-111

- **What runs where:** node-pty's native code runs in the pty utility process, which owns each terminal's master fd and its streams. It holds no vault key and no privileged-secret port.
- **No confinement is claimed:** there is no sandbox and no seccomp. A compromised or malicious native build has the same user's filesystem and network authority. It can read terminal bytes, and it can bypass the JS `SpawnFn` checks. Environment scrubbing and an isolated process confine nothing.
- **Environments:**
  - the pty process's own fork environment is `ptyLaunchEnvironment` (the daemon's allow-list, plus `SSH_AUTH_SOCK` and the handed-over program paths), never `process.env`;
  - a shell's environment is DC-3a's `buildPlainTerminalEnv(..., { stripSecretNames: true })`, plus `PWD` and `TERM`. Retained credential sockets and helpers (`SSH_AUTH_SOCK`, git's credential helper) stay; **it does not promise that every secret is removed**.
- **The shell:** the shell and cwd are chosen by DC-3a's selection; argv is exactly `[shell]`, with no login flag added. The shell's own startup files run as they would in any terminal.
- **Resource defaults** (existing): 64 terminals per pty process, 8 plain terminals per workspace, 1 MiB / 8 MiB input bytes and 1024 / 8192 input entries, and output credits of 1 MiB high, 256 KiB low and 4 MiB hard. These are not CPU or rate quotas. A descendant that escapes its process group is outside them (the existing group-liveness residuals).

**RR-111 (pending owner acceptance; master-master carries it to the owner):** the native terminal backend runs unconfined native code from a third-party package in a same-user process that sees terminal bytes. Workstream: terminals; ticket: OS-3p; gate: Phase 1a L17. Mitigations:
- the pinned and verified inputs (§5);
- the load-time hash check (§6);
- no secret port in the pty process;
- the conformance gates below.

It cross-references the existing group and descendant residuals, and does not replace them.

## 8. Support matrix

| Platform | Artifact validation | Native load | Usable terminals in v1 |
|---|---|---|---|
| Linux x64 | The build manifest and staging test | The load test in CI (§9) | Yes, once §9 passes |
| macOS arm64 / x64 | The manifest hash of each prebuild file | [unverified] until OS-21's jobs | Not until OS-21 proves the spawn-helper, session and fd behaviour on the real platform |
| Windows | Nothing staged | No | **No.** `createNodePtySpawn` keeps refusing win32 and `daemon-host/src/terminals/shell.ts` returns no shell (`spawn_failed` / `shell_unavailable`). Enabling it needs a separately reviewed job-object and liveness design, shell selection, a repin past PR 922 (§3), and its own ticket |

## 9. Tests and conformance gates

**The smoke test (corrected, M1):** terminal OUTPUT never reaches the control channel.
- A granted, attached data-channel viewer receives a marker the shell prints, and acknowledges output credits.
- The test asserts ZERO terminal bytes on control; control proves only spawned, exit and group state.
- Until DC-3b is implemented, a privileged smoke harness drives the same channels, without enabling any renderer access and without a fake broker attestation in production code.

**Native conformance (M5).** These are required tests against `node-pty` 1.1.0 and Electron 45.3.2. They are never skipped for a missing Code OSS tree or a missing toolchain, and a failing native proof blocks enabling the backend. Each has a discriminating mutant:

| Required proof | Mutant that must fail it |
|---|---|
| The isolated copied layout loads exactly the approved JS, native and helper files, outside every development `node_modules`, with no `NODE_PATH` | Remove the native file; change one byte; resolve from an ancestor `node_modules`; wrong platform or arch; the helper's execute bit removed |
| The load-time hash check refuses a swapped file before `dlopen` | The check skipped; compared against the file itself; a different list |
| `/bin/sh` gets a real TTY with the expected cwd and environment, and write, read and resize work | Pipes instead of a pty; no explicit cwd or environment; an inherited denied variable or a vault canary; a no-op resize |
| A granted data viewer receives the marker; control receives none | Data forwarded to control; no grant or no attach; the wrong conn |
| fd isolation and process-group cleanup with the shipped binding | A parent fd leaked on purpose; only the leader signalled; a no-op group kill; the group marked gone on the leader's exit |
| Input bounds, and output pause, credit and drop | Each terminal and process bound removed in turn; pause disabled; the native queue shape ignored; credit reset early |
| Revoke before kill, and late-spawn slot accounting, survive a throwing kill | No revoke; a revoked terminal granted; a slot freed on timeout or on the leader's exit while a descendant lives |
| A load failure and a restart keep the closed reasons and the old instance's charges | The loader's error echoed; availability claimed without a load; the instance budget reset; a switch after kill without the old handle's exit |
| The native and notices checks cannot pass by omission | The native suite skipped for a missing toolchain; an input hash bypassed; winpty's nested notices omitted; an unlicensed ConPTY file shipped |

The CI job: the desktop smoke job gains the build step before `npm run smoke`. The runner image has `make`, `g++` and Python, so the job installs nothing more.

## 10. Notices

`THIRD-PARTY-NOTICES.txt` is generated from the lockfile (`scripts/notices.mjs`), and its test must keep passing:
- `node-pty`: MIT, `LICENSE`, with three copyright lines (Christopher Jeffrey 2012-2015, Daniel Imms 2016, Microsoft Corporation 2018-present).
- `node-addon-api`: MIT, `LICENSE.md`.
- **Vendored inside `node-pty`:** winpty 0.4.4-dev (`deps/winpty/LICENSE`, MIT). It is not shipped in v1 (no Windows artifacts), but the generator gains nested-licence support, with a negative test, before any Windows build.
- **ConPTY binaries** (`conpty.dll`, `OpenConsole.exe`) have no licence file in the tarball and are not shipped.

## 11. OS-21's obligations for the native files

- **macOS:**
  - sign `pty.node` and `spawn-helper` with the app, under hardened runtime and library validation;
  - verify every nested executable's signature;
  - notarize and staple the app, and prove a native spawn in the notarized build;
  - never enable unsigned-library loading as a workaround.
  Signing changes the shipped files: the manifest's hashes are input checks, and the signed distribution is verified separately.
- **Windows (when enabled):** sign and verify every DLL and executable shipped, and name the supported architectures.
- **All platforms:**
  - `asarUnpack` the `native/node-pty` tree;
  - node-pty rewrites `spawn-helper`'s path from `app.asar` to `app.asar.unpacked`;
  - the load-time hash list must match the final staged files.

## 12. What stays as it is

- The pty process's spawn checks (an absolute `argv[0]` and cwd), the hand-over (OS-3h) and the terminal grant are unchanged; `node-pty` only replaces the refusing spawn.
- A terminal still cannot be opened from the renderer until DC-3b's implementation lands; an installed backend enables nothing on its own.
