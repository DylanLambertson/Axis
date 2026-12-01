// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The project actions' tier-4 cases on the real app (OS-3b, docs/design/own-shell-project-actions.md §8): AXIS_DESKTOP_SMOKE=projects
// runs main/projects-probe.ts with main's SCRIPTED dialog port (smoke bundle only: the picker and the boxes are scripted; the queue,
// main's realpath, the button mapping, the sender checks, the daemon and its gate are real).
// - (b) a registered, UNTRUSTED project's tasks.start is refused untrusted_project, and no native dialog is drawn;
// - a trusted project's tasks.start, with a worker the handler would use, reaches main's native dialog;
// - (a) an OBSERVATION: a tier-4 call the ending document posts as it unloads draws no dialog. Its delivery is not proven here;
//   the accept guard is pinned at unit level (window-epochs.test.ts "the verifier refuses an ended epoch");
// - (c) a push whose native confirmation was SPENT: the gate asks main's trust.check after the spend, main answers false because
//   the window's epoch ended in its registry (no window.gone, so the daemon keeps the connection and only T3 can refuse), and the
//   gate refuses E_CONFLICT untrusted, which reaches the page. T3-false-refuses is also pinned at unit level (project-trust.test.ts
//   "each condition refuses on its own"). The bare remote is checked too, but it is not the proof: in this harness an unrefused
//   push still fails at the git runner.
// Needs an unlocked secret service (AXIS_SMOKE_KEYRING=unlocked: the keyring job), a display (xvfb-run) and git; not `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { probeApp } from "./probe-app.mjs";

const keyring = process.env.AXIS_SMOKE_KEYRING === "unlocked";
const skip = process.platform !== "linux" ? "Linux-only" : keyring ? false : "needs an unlocked secret service (AXIS_SMOKE_KEYRING=unlocked): the keyring job";
// The probe app: a smoke bundle whose renderer is the probe page (the probe makes the document's handoff itself).
const app = skip ? undefined : await probeApp();
test.after(() => app && rmSync(app, { recursive: true, force: true }));
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "Axis Smoke", GIT_AUTHOR_EMAIL: "smoke@example.invalid", GIT_COMMITTER_NAME: "Axis Smoke", GIT_COMMITTER_EMAIL: "smoke@example.invalid", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });

function repo(dir, remote) {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "README.md"), "smoke\n");
  git(dir, "add", "README.md");
  git(dir, "commit", "-q", "-m", "initial");
  if (remote !== undefined) git(dir, "remote", "add", "origin", remote);
  return realpathSync(dir);
}

function isolated() {
  const bus = process.env.DBUS_SESSION_BUS_ADDRESS ?? "";
  assert.ok(bus !== "" && !bus.includes("/run/user/"), "refusing: run only inside an isolated dbus-run-session, never on the user's own session bus");
  assert.equal(process.env.XDG_CURRENT_DESKTOP, "GNOME", "needs XDG_CURRENT_DESKTOP=GNOME (without it Electron picks basic_text)");
  const data = process.env.XDG_DATA_HOME ?? "";
  assert.ok(data !== "" && !data.startsWith(join(userInfo().homedir, ".local")), "refusing: XDG_DATA_HOME must be a throwaway directory, never under the user's real ~/.local");
}

test("the project actions' tier-4 cases: untrusted no dialog, trusted reaches it, the unloading document draws none, a spent push refused at T3", { skip }, () => {
  assert.ok(process.env.DISPLAY || process.env.WAYLAND_DISPLAY, "no display: run under xvfb-run");
  isolated();
  const electron = createRequire(import.meta.url)("electron");
  assert.equal(typeof electron, "string", "the Electron runtime is not installed: node node_modules/electron/install.js");
  const root = mkdtempSync(join(tmpdir(), "axis-desktop-projects-"));
  try {
    mkdirSync(join(root, "data"));
    const bare = join(root, "remote.git");
    mkdirSync(bare);
    git(bare, "init", "-q", "--bare");
    const repos = { untrusted: repo(join(root, "repos", "untrusted")), trusted: repo(join(root, "repos", "trusted"), bare) };
    const env = { ...process.env, AXIS_DESKTOP_SMOKE: "projects", AXIS_DESKTOP_PROJECTS: JSON.stringify(repos), XDG_DATA_HOME: join(root, "data") };
    delete env.ELECTRON_RUN_AS_NODE;
    const r = spawnSync(electron, [app, `--user-data-dir=${join(root, "profile")}`], { env, encoding: "utf8", timeout: 240_000 });
    const line = r.stdout.split("\n").find((x) => x.startsWith("AXIS_DESKTOP_PROJECTS "));
    const out = `${r.stdout}\n${r.stderr}`.slice(-6000);
    assert.ok(line, `no probe report\n${out}`);
    const p = JSON.parse(line.slice("AXIS_DESKTOP_PROJECTS ".length));
    const log = `\n${JSON.stringify(p, null, 1)}`;
    console.log(`projects backend: ${p.backend}`);
    assert.notEqual(p.backend, "basic_text", "the secret service is not unlocked: this job proves nothing without it");
    assert.equal(p.daemonReady, true);
    assert.deepEqual(p.connect, { ok: true }, log);
    // The add actions went through main's picker and dialog (scripted presses), main's realpath and the daemon's register.
    assert.equal(p.untrusted.add, "added_read_only", log);
    assert.equal(p.untrusted.status.outcome, "status_read_only", log);
    assert.equal(p.trusted.add, "added", log);
    assert.equal(p.trusted.status.outcome, "status_trusted", log);
    // (b) refused before the approval: the method's own untrusted refusal, and no native dialog.
    assert.equal(p.b.start.code, "E_CONFLICT", log);
    assert.equal(p.b.start.details?.reason, "untrusted_project", log);
    assert.equal(p.b.native, 0, `(b) no native dialog for a call that cannot succeed${log}`);
    // The trusted project's tasks.start reaches main's native dialog (the positive control of (b)).
    assert.deepEqual([p.d.home, p.d.agent], [true, true], `a real worker for the trusted project${log}`);
    assert.equal(p.d.start.code, "E_APPROVAL_REQUIRED", log);
    assert.equal(p.d.native, 1, `a trusted project's tasks.start draws main's dialog${log}`);
    // (a) the ending document's last tier-4 call draws nothing.
    assert.equal(p.a.native, 0, `(a) no dialog for the ended document${log}`);
    assert.equal(p.reopen.outcome, "opened", log);
    // (c) the push's confirmation was spent, then main's trust.check ended the lifetime: refused, and nothing reached the remote.
    assert.equal(p.c.ws, true, log);
    assert.equal(p.c.plan, true, log);
    assert.equal(p.c.asked, "E_APPROVAL_REQUIRED", log);
    assert.equal(p.c.shown, true, log);
    assert.equal(p.c.resolved, true, log);
    assert.equal(p.c.flipped, 1, `(c) main's trust.check was asked after the confirmation was spent (the call reached the gate)${log}`);
    assert.equal(p.c.flipAnswer, false, `(c) and answered false once the epoch ended: T3 flipped between the spend and the gate${log}`);
    assert.deepEqual([p.c.retried.code, p.c.retried.details?.reason], ["E_CONFLICT", "untrusted"], `(c) the gate's own refusal, answered to the page${log}`);
    assert.equal(git(bare, "for-each-ref").trim(), "", `(c) the bare remote received nothing${log}`);
    // Every native dialog drawn: (d) one and (c) one; none for (b) or (a).
    assert.equal(p.nativeTotal, 2, `exactly two native dialogs in the whole run${log}`);
    // Observed, never asserted: whether Electron settles a real folder picker when its window is destroyed (RR-114).
    console.log(`picker on a destroyed window: ${JSON.stringify(p.pickerOnClose)}`);
    assert.equal(r.status, 0, `main quit cleanly\n${out}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
