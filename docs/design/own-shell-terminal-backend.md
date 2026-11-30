# Own shell: the terminal backend (OS-3p)

- **Status:** proposed. The build and delivery decisions are recorded in §5 and §6. RR-111 (§7) is pending owner acceptance.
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
- **the builder:** node-gyp **12.4.0**, inside the OFFICIAL Node 24.22.1 linux-x64 release, which the build downloads itself from nodejs.org and checks against the release tarball's sha256 committed in the manifest (cross-checked against nodejs.org's signed `SHASUMS256.txt`) before writing it. The manifest also pins `bin/node`'s sha256, node-gyp's `package.json` and a tree hash of node-gyp, checked again after extraction. That whole tree, npm's own modules included (node-gyp loads ten of them from `lib/node_modules/npm/node_modules`), is what the build container runs: never the CI runner's own Node. It is never `npx` and never an ambient install, and nothing new enters `package-lock.json`;
- **the staged native files and their sha256** (§6), per platform:

| Platform | File | sha256 |
|---|---|---|
| darwin-arm64 | `prebuilds/darwin-arm64/pty.node` | `e6457d66f45af3facd02920a5b212164e80fe0bb758afe6e6eab1eceeba3fc9a` |
| darwin-arm64 | `prebuilds/darwin-arm64/spawn-helper` | `21c589109bca43e287df884f3c34ab888033a83927ea7d273949ac5030583f26` |
| darwin-x64 | `prebuilds/darwin-x64/pty.node` | `edab585d5c5c7bf35143a7a53b7d72652e90723b5f9635dfd55b2333f7069198` |
| darwin-x64 | `prebuilds/darwin-x64/spawn-helper` | `46a4455777c6122d7e71cd706ea4b37b19bedd297684be8b6dabb833ff2a3965` |
| linux-x64 | `build/Release/pty.node` | `b4f8ef67cb0dd2299ef5552625c6fd1634384993f16e7c3d855b14a92182ddb8`, the patched build (RR-120, §7), promoted by a reviewed commit with its attestation (below and §9). **No reproducibility claim** is made: a later build that differs is refused, and replacing it needs a new promotion |

**The Linux build** (`apps/desktop/scripts/build-native.mjs`, run explicitly by the bundle and CI, never as an install script):
1. Verify the `node-pty` lock entry against the manifest (P1's checks) and node-addon-api's installed version.
2. **The build environment is pinned by digest:** `docker.io/library/buildpack-deps`, its linux/amd64 manifest digest in the manifest. It is pulled by digest only (never a tag) and `docker image inspect` must name that repository and digest (docker's short form) before anything of it runs; every docker call has an empty `DOCKER_CONFIG`. The tools it must already contain are checked by exact version, offline, before the build: the compiler and interpreter that run (`g++-12`, `gcc-12`, `cpp-12`, `libstdc++-12-dev`, `python3.11`) and their metapackages, `make`, `binutils` and `libc6-dev`. Nothing is installed inside it. A hosted runner label such as `ubuntu-24.04` is NOT a pin (GitHub updates those images weekly), so the runner only hosts the container.
3. Fetch the toolchain (above) and the headers: every hop must be https and on an allow-listed host (nodejs.org; electronjs.org, www.electronjs.org and the pinned final host artifacts.electronjs.org), at most three redirects, each recorded, a size cap and a time bound. The bytes are checked against the committed sha256 BEFORE they are written. Each archive is listed before extraction (only plain files, directories and, for the Node release, relative links that stay inside it) and must hold exactly one top-level directory; no Python bytecode may sit in the inputs.
4. Apply the one reviewed source change (RR-120, `scripts/native-patch.mjs`), unconditionally, on the host, to the copied sources: `src/unix/pty.cc` must be the manifest's `patch.originalSha256`, the inserted text (`native/pty-close-fds.inc`) its `patch.patchSha256`, each of the three anchors must occur exactly once, and the result must be its `patch.patchedSha256`; the build prints all three on one marker line, and the promotion checks that line in every run and records the three hashes in the attestation (`patch`).
5. Run node-gyp in a container with NO network, a read-only root, a non-root user, no capabilities, no new privileges, a tmpfs for scratch and HOME (no reused node-gyp cache), CPU, memory, pid and time limits, and exactly two bind mounts: the inputs read-only, one empty output writable. Its environment is `HOME`, `PATH` and `PYTHONDONTWRITEBYTECODE` only; no `npm_config_*`, proxy or token reaches it or any child. `--nodedir` points at the verified headers; node-addon-api resolves to the pinned root copy. There is no native-output cache.
6. The output is read from the container's directory with no symlink on its path, as a regular file of bounded size; a COPY of those verified bytes is what is kept and uploaded. Its sha256 and the build log's sha256 are printed, and the log is kept for a failed build too. Fail closed on any mismatch or missing tool. There is no fallback download and no silent skip. A pull request's own CI run executes that PR's build code on a networked runner (the usual CI residual), so the promotion (below) takes its record only from a push-to-main run of a reviewed commit.

**The promotion as built (P3, `apps/desktop/scripts/promote-native.mjs`).** Everything is read from the canonical repository by name (a constant, never the checkout's remotes or a local ref). It takes at least two runs of `.github/workflows/native-build.yml`, each a successful `push` to `main` of that repository at a DISTINCT commit that the API compares as on main (a pull request's run executes that PR's own code and never counts). At each run's commit the manifest (all but its linux-x64 entry) and the lock's node-pty and node-addon-api entries must equal the ones promoted, and the build step's log must carry its record exactly once with the manifest's image and tools: the run built exactly the inputs the attestation names. Each artifact is read as regular files with no link on the path (`build.log` and `artifact/pty.node`, the hashes the run printed), and the `pty.node` hashes must be identical. It writes the attestation `apps/desktop/native/attestations/linux-x64-<sha256>.json` (`kind: axis.native-build/1`: the repository, the workflow, the hash, the image, the tools, the Node release, the headers, the package, each run's id, attempt, commit, log hash and the blob ids of the build script and workflow at that commit, and the archive's release, asset name and hash) and changes ONLY the manifest's linux-x64 entry. It uploads nothing: the release asset is the owner's action (it prints the command, with the log copied under the asset's own name), and `--verify-asset` checks the uploaded asset against the attestation. That last step is enforced at review, not by code: the promotion pull request is not merged until its `--verify-asset` output is in the pull request, so the "promotion refused when the archive upload fails or does not match" rule above is a process rule. The attestation is a record, never a run-time input: the loader (P4) trusts only the reviewed manifest. The first real runs (the #788 merge and its two pull-request runs) all produced pty.node `e333c757…cea6`. That output was never promoted: its conformance run found RR-120 (§7), and the output promoted is the patched build (§9).

**The first Linux output (trust on first use).** There is no earlier hash for the first build to be checked against. It is promoted by one reviewed commit that records the output's sha256 in the manifest, together with what produced it:
- the source, lock and manifest commit;
- the container image's digest;
- the build record: the CI run id, the sha256 of its full log, and the toolchain versions the build logged.

**The build record is kept durably, not on CI.** CI logs and artifacts expire (90 days by default), so a run URL alone is not a record. Before the promotion commit is accepted, the log is archived as an asset of a project-owned release (`native-build-records`), and the record is committed beside the manifest as an attestation file (`apps/desktop/native/attestations/`). It names the output's sha256, the CI run id, the image digest, the archived asset's name and the log's sha256. The run URL stays only as an extra pointer. Promotion is refused when the archive upload fails or its hash does not match the record. The repository owner keeps the archive, and deletes neither the asset nor the attestation for as long as that output is approved or shipped in any supported build.

Normal staging accepts only that promoted hash. This trusts the first build's builder and compiler: it does not prove that the binary corresponds to the source, and a compromised first build would bless its own malicious output. That limit is part of RR-111 (§7). An image bump is a new promotion.

Tests of the build script: it refuses a changed image digest; it refuses a wrong headers hash; it refuses another node-gyp version; it refuses a wrong tarball integrity; and the staged files are compared to the manifest list (one changed byte fails). macOS prebuilds come from the same lock-verified tarball, so the staging compares each file to the manifest; no build runs there.

`@electron/rebuild` (33 more packages) and node-gyp as a dev dependency (about ten direct dependencies plus their tree) were considered and not chosen: each adds an unreviewed tree for no safety over the pinned toolchain copy.

## 6. Delivery and loading

**The layout:** a private, complete package copy, never a sibling `.node` file. The bundle stages `node-pty`'s runtime JavaScript (`package.json` and `lib/*.js`, without tests or maps) plus ONLY the approved native files for the target platform, at the upstream loader's own paths, into `dist/app/native/node-pty/`:
- Linux: `build/Release/pty.node`;
- macOS: `prebuilds/darwin-<arch>/{pty.node,spawn-helper}` (`spawn-helper` gets its execute bit, which the tarball lacks);
- Windows: nothing (§8).

node-pty's own loader (`lib/utils.js`) SEARCHES `build/Release`, `build/Debug` and `prebuilds/<platform>-<arch>` in turn, so it could load an unlisted file placed earlier on that path (as measured on the 1.1.0 loader). The staged copy therefore replaces `lib/utils.js` with a small reviewed loader of our own (in the repo, its hash in the manifest). It loads exactly ONE approved absolute path: no search, and no fallback to another candidate when the approved one fails to load.

**The loader:**
- `pty-entry` loads the package ONLY by an explicit absolute path from its own directory (`createRequire(join(__dirname, "native", "node-pty", "package.json"))`). It never resolves a bare `node-pty`, and never uses `NODE_PATH` or an ancestor `node_modules`.
- **Verify, then load that same path.** The list of approved files and their sha256 is bundled into `pty-entry.cjs` at build time. Before anything loads:
  - the loader checks that no native candidate exists outside the list (any `.node` under `build/` or `prebuilds/` that is not approved refuses);
  - it hashes the approved file and loads exactly that absolute path;
  - on macOS it hashes `spawn-helper` before each spawn.

  A mismatch or an extra candidate refuses with the closed reason below.
- **What the check does, and does not, protect against:** it detects changed or added native bytes while `pty-entry`, its bundled list and the loader stay trusted. It does NOT defend against:
  - an attacker able to replace `pty-entry` and its list too;
  - a malicious binary that was itself approved;
  - a same-user writer racing the file between the hash and the load.

  The application tree is not authenticated as a whole by this list. Those cases are part of RR-111.
- The same tree is unpacked from `app.asar` in packaged builds (`asarUnpack`, OS-21).

**The loader as built (P4).** `apps/desktop/pty/native-loader.ts`, used only by the pty entry. It runs at the first spawn, and only in a build with `__AXIS_NATIVE_TERMINAL__` on. While that is off (every build until P6), the pty entry's spawn is the old refusal function, and the loader's code is not in the bundle at all (a test checks the metafile and the text). The pty entry is now built with syntax minification (it removes the off branch), so the rest of that bundle's bytes differ from before: only its spawn is the same. P6 flips it, and P6 needs the owner's acceptance of RR-111 and a second reviewer's pass.
- **The list:** taken at build time from the manifest alone (`nativeList` in `scripts/native-stage.mjs`), never from the attestations, which are a record. Exactly one promoted entry at the fixed table's path gives the list; anything else bundles an empty list, which refuses. A CI test keeps every promoted Linux hash in step with its committed attestation.
- **Before anything loads:**
  - the platform must be in the fixed table (linux-x64);
  - the root must be absolute and its own realpath;
  - the WHOLE tree is walked with lstat. Any entry that is not a listed file or one of their directories refuses: an extra candidate under any name or case, a link, a device;
  - every directory and file must be owned by this uid or by root (an installed tree), and not writable by group or other;
  - every directory above the root, up to `/`, must be owned by this uid or by root, and not writable by group or other unless it is sticky (as `/tmp` is: nobody but an entry's owner can rename or remove it). DECISION (2026-11-29): the owner may be root as well as this uid, because an installed package is root-owned, and root can replace anything anyway;
  - each listed file is opened with O_NOFOLLOW, and the opened descriptor is fstat'ed: the same inode lstat saw, a regular file of bounded size with exactly one link. It is hashed from that descriptor against the list.
- **The load:** only then `createRequire(<root>/package.json)("./lib/index.js")`. The staged `lib/utils.js` is ours (`apps/desktop/native/node-pty-utils.js`, its hash in the manifest; upstream's copy must still match its pinned `upstreamSha256` at staging). It loads exactly `build/Release/pty.node`, and refuses every other name (the Windows callers' `conpty`, `conpty_console_list` and `winpty`) and every other platform.
- **Failure:** any refusal or throw (EACCES included) is cached. Every later spawn gets the same closed message whatever the cause, so there is no oracle between causes. One closed line, `native terminal backend unavailable`, goes to stderr, once. There is no retry in v1: the next pty process (an app restart, or "Restart terminals") evaluates again.
- **Not defended against** (the stated limits above, unchanged): a same-user swap between the hash and the load, a replaced entry and list, and an approved malicious binary. There is no cheap way to close the swap: the load goes through `require` by path, not through the verified descriptor.
- **What the no-oracle rule does not cover:**
  - a failure after the native module was loaded (the package's `spawn` missing) leaves that module loaded, with its initialisation run;
  - the first spawn's latency differs by cause (a refused list returns at once, a hash mismatch after reading the files), a timing signal outside the one-message rule.
- **Packaging and build notes:**
  - a root inside an `.asar` archive refuses: Electron's fs answers made-up stats there and redirects the native load to `app.asar.unpacked`. OS-21 passes the unpacked path, read through plain fs;
  - the ancestor rule means a tree built under a group-writable directory (a umask of 002, for example) refuses at run time. That fails closed, and P5's load test builds under a umask of 022. The same holds for a root-owned group-writable ancestor (an old Debian `/usr/local`, a WSL `/mnt/c`): refused, and OS-21's install location must not be under one;
  - `pty.node`'s own dynamic links (its `DT_NEEDED` libraries and any RPATH or RUNPATH) resolve outside the checked tree. P5 asserts that the promoted binary has no RPATH or RUNPATH and needs only system libraries.
- **darwin:** the `spawn-helper` check before each spawn is left to OS-21, with the macOS row of §8. In v1 the table has no darwin entry, so darwin refuses (`spawn_failed`), and Windows refuses as before.

**When it loads:** lazily, at the FIRST terminal spawn, never at the pty process's start. The signal guard is installed long before. git and forge execution, which the same process serves, never touch it.

**Failure states.** The closed reason is the existing `spawn_failed`; no loader path, file name or error text is ever sent or logged beyond a closed event:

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
  - **the pty process itself** runs with `ptyEnvironment` (`pty-launch.ts`: the daemon's allow-list, plus `SSH_AUTH_SOCK` and the handed-over program paths), never `process.env`. Its own `SSH_AUTH_SOCK` is for its git and forge execution;
  - **a plain terminal's shell** gets DC-3a's `buildPlainTerminalEnv(daemonEnv, { stripSecretNames: true, platform })`, built from the DAEMON's environment (`daemonEnvironment`, whose allow-list has no `SSH_AUTH_SOCK`), plus `PWD` and `TERM`, with no user environment, no shell integration and no passthrough. So a shell does NOT inherit the pty process's SSH socket. The sanitiser keeps a socket or a credential helper only if it is present in that daemon-derived source.
  - Name filtering (the deny-list and secret-name pattern in DC-3a's sanitiser) cannot remove every secret: **it does not promise that every secret is removed**. Widening the daemon's allow-list is not part of this ticket.
- **The shell:** the shell and cwd are chosen by DC-3a's selection; argv is exactly `[shell]`, with no login flag added. The shell's own startup files run as they would in any terminal.
- **Resource defaults** (existing): 64 terminals per pty process, 8 plain terminals per workspace, 1 MiB / 8 MiB input bytes and 1024 / 8192 input entries, and output credits of 1 MiB high, 256 KiB low and 4 MiB hard. These are not CPU or rate quotas. A descendant that escapes its process group is outside them (the existing group-liveness residuals).

**A FOUND DEFECT, RR-120 (fixed by the patched build, closed by its promotion, §9).** The first real conformance run (run 46330195393, PR #794) showed the shell inside a terminal holding fds of the pty utility process: 30 (`anon_inode:inotify`), 32 (a socket) and 103 (Electron's `v8_context_snapshot.bin`), besides its 0, 1 and 2.
- **Root cause:** node-pty 1.1.0's Linux path (`src/unix/pty.cc`) calls `forkpty`, then in the child only resets its signals, `chdir`s, sets its ids and calls `execvp`. Nothing closes the fds above 2, so every fd of the Electron utility process that is not close-on-exec reaches every shell and every program it runs. The macOS path uses `posix_spawn` with `POSIX_SPAWN_CLOEXEC_DEFAULT`, which closes them.
- **Consequence:** the socket is very likely one end of the utility process's IPC. A terminal is meant to be a pty and nothing more, and the tier model assumes that.
- **Fix (decided: a backport):** node-pty's own fix from its 1.2 line (`1.2.0-beta.18`, `src/unix/pty.cc` lines 127 to 146 there, called at line 477), carried as the one reviewed, hash-pinned change to the pinned 1.1.0 source (step 4 of the Linux build). In the forkpty child, right before `execvp`, every fd above 2 is marked close-on-exec: `close_range(3, ~0U, CLOSE_RANGE_CLOEXEC)` first. If that fails (a kernel before 5.11, or a seccomp filter), the child walks `/proc/self/fd` with `getdents64` into a stack buffer and marks every fd listed, whatever its number. Only if `/proc` cannot be read does it run `fcntl` on every fd below the open-file limit (read in the parent before the fork, because `getrlimit` is not async-signal-safe; an unlimited limit is capped at 2^20), with no early exit at a gap. The child uses only `open`, `close`, `fcntl`, `memcpy` and raw system calls, and allocates nothing. The differences from upstream are all stricter:
  - the syscall numbers and the flag are defined when the headers lack them, on x86-64 and arm64 only (their ABI values), and any other architecture without them fails to compile, so the `close_range` path is always compiled;
  - the `/proc` walk is exact; upstream's fallback stops at the first gap after fd 15, which would miss fd 103 here;
  - the limit loop runs to the limit with no early exit. It is the last resort (only when `close_range` fails AND `/proc` cannot be read) and is slow at a high limit: about 0.64 s per spawn at a limit of 2^20.
  The terminal checks only reach the `close_range` path on a current kernel, so the conformance job also builds a standalone harness of the same C text (`conformance/fd-fallback.cc`) that forces each path in turn: `close_range`, the `/proc` walk (with an fd above a lowered limit), and the limit loop must each leave the child only 0, 1 and 2. It also checks that 0, 1 and 2 are NOT close-on-exec (the C library reopens a closed fd 2 on `/dev/null` at exec, so the listing alone would hide a marked stderr), and three variants of the C text that mark fd 2 through each path must be caught. With nothing marked, the harness must see the leak. It builds with the runner's own g++ and `-Werror`, so a runner image update with a new warning turns this advisory step red: the signal to look. The fds are only marked, not closed, so a failed `execvp` still reports and `_exit`s as upstream does. When a stable node-pty 1.2 is pinned, the patch is dropped.
- **Closing:** the patched build changes `pty.node`, so it needs its own three-run promotion. RR-120 closes only when `child-fds` passes on the PROMOTED patched build in the real run; the register row then links that run. The conformance check stays a hard failure until then. Done: the promoted build `b4f8ef67…` passed `child-fds` in each of its three promotion runs ([46357125608](https://github.com/DylanLambertson/Axis/actions/runs/46357125608), [46370730816](https://github.com/DylanLambertson/Axis/actions/runs/46370730816), [46372354694](https://github.com/DylanLambertson/Axis/actions/runs/46372354694)), and the conformance step itself stays a hard failure for any later regression.

**RR-111 (pending owner acceptance):** the native terminal backend runs unconfined native code from a third-party package in a same-user process that sees terminal bytes. Workstream: terminals; ticket: OS-3p; gate: Phase 1a L17. Mitigations:
- the pinned and verified inputs (§5);
- the exclusive verified load (§6), within its stated limits;
- no secret port in the pty process;
- the conformance gates below.

It also records:
- the trust on first use of the first Linux build (§5);
- the limits of the load-time check (§6): a replaced entry and list, an approved malicious binary, a same-user race.

It cross-references RR-2 (escaped process groups) and RR-99 (a terminal's working directory between check and exec), and replaces neither.

## 8. Support matrix

| Platform | Artifact validation | Native load | Usable terminals in v1 |
|---|---|---|---|
| Linux x64 | The build manifest and staging test | The load test in CI (§9) | Yes, once §9 passes |
| macOS arm64 / x64 | The manifest hash of each prebuild file | No in v1: the loader's table has no darwin entry (`spawn_failed`); OS-21 adds it, with the spawn-helper check before each spawn, and installs where no ancestor is group- or other-writable | Not until OS-21 proves the spawn-helper, session and fd behaviour on the real platform |
| Windows | Nothing staged | No | **No.** `createNodePtySpawn` keeps refusing win32 and `daemon-host/src/terminals/shell.ts` returns no shell (`spawn_failed` / `shell_unavailable`). Enabling it needs a separately reviewed job-object and liveness design, shell selection, a repin past PR 922 (§3), and its own ticket |

## 9. Tests and conformance gates

**The smoke test:** terminal OUTPUT never reaches the control channel.
- A granted, attached data-channel viewer receives a marker the shell prints, and acknowledges output credits.
- The test asserts ZERO terminal bytes on control; control proves only spawned, exit and group state.
- Until DC-3b is implemented, a privileged smoke harness drives the same channels, without enabling any renderer access and without a fake broker attestation in production code.

**Native conformance.** These are required tests against `node-pty` 1.1.0 and Electron 45.3.2. They are never skipped for a missing Code OSS tree or a missing toolchain, and a failing native proof blocks enabling the backend. Each has a discriminating mutant:

| Required proof | Mutant that must fail it |
|---|---|
| The isolated copied layout loads exactly the approved JS, native and helper files, outside every development `node_modules`, with no `NODE_PATH` | Remove the native file; change one byte; resolve from an ancestor `node_modules`; wrong platform or arch; the helper's execute bit removed |
| The load-time hash check refuses a swapped file before `dlopen` | The check skipped; compared against the file itself; a different list |
| Exactly the approved native path loads: never an unlisted candidate, never a fallback | An unlisted `build/Release`, `build/Debug` or lib-relative `pty.node` added without changing any listed byte; the approved module made to fail to load (no other candidate may load) |
| The build environment and the first output are pinned | A changed image digest refused before the build; staging accepts only the promoted hash |
| `/bin/sh` gets a real TTY with the expected cwd and environment, and write, read and resize work | Pipes instead of a pty; no explicit cwd or environment; an inherited denied variable or a vault canary; a no-op resize |
| A granted data viewer receives the marker; control receives none | Data forwarded to control; no grant or no attach; the wrong conn |
| fd isolation and process-group cleanup with the shipped binding | A parent fd leaked on purpose; only the leader signalled; a no-op group kill; the group marked gone on the leader's exit |
| Input bounds, and output pause, credit and drop | Each terminal and process bound removed in turn; pause disabled; the native queue shape ignored; credit reset early |
| Revoke before kill, and late-spawn slot accounting, survive a throwing kill | No revoke; a revoked terminal granted; a slot freed on timeout or on the leader's exit while a descendant lives |
| A load failure and a restart keep the closed reasons and the old instance's charges | The loader's error echoed; availability claimed without a load; the instance budget reset; a switch after kill without the old handle's exit |
| The native and notices checks cannot pass by omission | The native suite skipped for a missing toolchain; an input hash bypassed; winpty's nested notices omitted; an unlicensed ConPTY file shipped |

**The conformance job as built (P5).** `Native conformance (node-pty, linux-x64, advisory)` in `.github/workflows/native-build.yml`, after the build job and with its triggers (pull_request, push to main). It is the ONLY place the built `pty.node` runs.
- **Setup:** the job uses THIS run's artifact, never a release asset, with a read-only token and no secrets. It runs the Electron of the pinned version (asserted by both levels), with no display (headless, no window), under `umask 022`. The job has a 10-minute limit, each step its own, and every shell's group is killed in a `finally` and then checked gone (a zombie counts as gone; a cleanup failure is reported after the run's first failure, never in its place). The Electron steps set `ulimit -c 0 -n 1024`: hygiene, not containment (the runner is ephemeral and runs this PR's code anyway).
- **Stage** (`apps/desktop/conformance/stage.mjs`):
  - the artifact's hash must equal the expected one, the committed manifest's promoted linux-x64 entry (`conformance/expected.mjs`). Before the promotion it was a first build's constant there; the promotion commit deleted it, and a test keeps any hash out of that file;
  - the bundles are built from the committed manifest; a scratch manifest, written outside the repository, is used only for an unpromoted manifest (the unit tests' fixtures now);
  - every conformance bundle is stamped as a TEST bundle, which `assertShippable` refuses: any bundle built with the native terminal on (every such build until P6, which changes the rule) or from another manifest, so none can ship before or after the promotion. OS-21's packaging must call it, and should also compare the compiled `__AXIS_NATIVE_TERMINAL__` and list in `pty-entry.cjs` with the committed manifest;
  - three test bundles are staged through the real bundle and staging code: good; tampered (one byte of the staged module flipped); extra (an added `build/Debug/pty.node`);
  - the good tree must be exactly the loader's list (directories 0700, files 0644);
  - the module must match its pins exactly: NEEDED `libc.so.6`, `libgcc_s.so.1` and `libstdc++.so.6`; no RPATH or RUNPATH; SONAME `pty.node`; the newest symbols GLIBC_2.34 and GLIBCXX_3.4.22. So the run-time floor is glibc 2.34.
- **Level 1** (`conformance/main.cjs` and `level1.mjs`): an Electron main forks the staged `pty.cjs` with the product's fork options, does the acknowledged control hand-over, and drives the real pty entry through `@axis/pty-process`'s own client. For the good tree it checks:
  - the spawn;
  - exactly one native module mapped in the pty process, the staged path with the verified inode, and none in main;
  - output over a granted, attached data connection;
  - resize (`stty size`);
  - the shell's fds (exactly 0, 1 and 2 on its pts);
  - only Unix and netlink sockets in the pty process (an allowlist: every socket must be listed in its `net/unix` or `net/netlink` table, so an internet, ICMP, UDP-Lite or packet socket fails): a snapshot at one instant, of the pty process only (not its shells or exec children), which fails when any fd link or either table cannot be read or when no socket at all is seen;
  - `exit 7` reported as 7;
  - SIGTERM reaching a background child in the shell's group, and SIGKILL ending the shell;
  - unread input refused once the measured queue passes its bound: the terminal is put in raw mode (confirmed by a sentinel the shell prints after `stty`; a canonical tty never pushes back) and its shell exec's into `sleep`, then 2.5 MiB is written against the 1 MiB bound (the 1.1.0 queue shape);
  - git exec still working.

  For the tampered and extra trees it checks the closed `spawn_failed` twice, exactly one stderr line `native terminal backend unavailable`, no module mapped, the process alive, and exec working. A separate step runs the tampered tree with the load checks and must see it fail at the `spawn` check, so level 1 cannot pass vacuously.
- **Level 2** (`conformance/abi.mjs`, `ELECTRON_RUN_AS_NODE=1`): node-pty through the real `entryLoader` only. It pins `_writeStream._writeQueue`, `createNodePtySpawn`'s pending counters and its group, and exit-code and signal reporting.
- **The first real run** (run 46330195393): the stage passed (the expected hash, the pins); level 1 passed through the spawn, the native load (exactly the staged module, the verified inode), output and resize, so the loader's ancestor rule holds on the runner's temp directory and headless startup works. It then FAILED `child-fds` (RR-120, §7). The job stayed red until the patched build: it is advisory, and P6, which makes it required, could not pass while it failed. Level 1 reports every check after the spawn, and the refusal, vacuity and level 2 steps run even when the good tree failed, so one run shows everything.
- **Still open from the table above** (P6 or the tickets named there): the data-versus-control byte separation in the desktop smoke, revoke before kill, the late-spawn slot accounting, a restart keeping the instance's charges, the notices rows, and macOS (OS-21).
- **The record:** each level 1 run records every check it ran, passed or failed (`checks.mjs` LEVEL1_*), and the step "Level 1 ran every check" fails on a missing one, so no run passes by skipping a check. The record proves a check RAN, not what it judged. The named rules (the version, the closed line, the record, the cleanup, the maps, the fds, the network, the session) are pure functions in `checks.mjs` with unit tests and named mutants (`scripts/mutation/os-3p-conform.mjs`); the remaining comparisons in `level1.mjs` and `abi.mjs` (an exit code, a printed value) are inline and run only in CI. `native-load` is fatal like the spawn: nothing more is driven through a module that is not the verified one.
- **The promotion of the patched build (done):** after the patch merges, three push-to-main runs that CONTAIN the patch: the merge's own run, and the next two merges to main. Each must print the patch line exactly once, equal to the manifest's three hashes, and the attestation carries the `patch` block. Run 1 is the merge of the patch PR (#797); runs 2 and 3 are the next two merges to main, whatever they are. DECISION (2026-11-30): three push-to-main runs at three DISTINCT commits with identical build scripts are accepted, with the patch PR's two identical builds (runs 46349421053 and 46351290028, both `b4f8ef67…`) as more evidence. The differing-script runs were the stronger evidence for the unpatched chain; what this promotion must show is that independent runners at distinct reviewed commits with identical verified inputs (the manifest, the lock, the patch hashes and the tools, each checked per run) produce the same bytes, and the patched build has already reproduced across two runs. The three runs: 46357125608 at `9e50f596b5476465c5a2106698786098081e1612` (#797), 46370730816 at `0d3148449a2db04c610c9b94db90da41e6f27291` (#802) and 46372354694 at `ffb605679df38b60e7ac55bb1adda31ef64f1078` (#801). Each built `b4f8ef67cb0dd2299ef5552625c6fd1634384993f16e7c3d855b14a92182ddb8`, printed the patch line once (equal to the manifest's three hashes), and passed every conformance check, `child-fds` included. The promotion commit adds the attestation `apps/desktop/native/attestations/linux-x64-b4f8ef67cb0dd2299ef5552625c6fd1634384993f16e7c3d855b14a92182ddb8.json`, switches the manifest's linux-x64 entry, and deletes the expected constant. That pull request is merged only after the owner has archived run 46357125608's log as the release asset and the `--verify-asset` output is in it; RR-120 is closed with links to those `child-fds` passes.
- **The recorded counter-test of RR-120:** run 46330195393, the unpatched build, fails `child-fds`. A fix must make the same check pass on the promoted build.
- **Until P6:** the job is advisory. P6 makes it required, a branch protection change that is the owner's. P6 must also add CODEOWNERS, with code-owner review required in branch protection, for `.github/workflows/**`, `apps/desktop/conformance/**`, `apps/desktop/native/**`, `apps/desktop/pty/**`, the four native scripts (`bundle`, `native-stage`, `promote-native`, `build-native`) and `packages/pty-process/**`: a pull request that rewrites the job under the same name must not pass the required check. The push-to-main run is the authoritative one, and `pull_request_target` is never used (it would run this PR-controlled build with a write token).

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
