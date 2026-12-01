// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The project actions' tier-4 probe (smoke/projects.test.mjs, OS-3b §8 and §9), built ONLY into the smoke bundle (smoke-modes.ts):
// with AXIS_DESKTOP_SMOKE=projects in an unpackaged smoke build. It needs the keyring job (an unlocked secret service), like the
// tier-4 probe, and drives the probe page (smoke/probe-app.mjs) through its own preload API only (`window.axis`, with the
// document's own private port handoff, connect-probe.ts PROBE_PRIVATE).
//
// The SCRIPTED DIALOG PORT replaces only the drawing: the folder picker, the project dialogs' and the native confirmation's
// `showMessageBox`. The queue, the life and binding checks, main's realpath, the button mapping, the sender checks and the daemon
// stay real. It also scripts the tier-4 case (c): one `trust.check` before which the window's epoch ends in main's registry only
// (no window.gone, so the daemon keeps the connection and only main's T3 answer can refuse), answered from the real state.
//
// The cases: (b) a registered, UNTRUSTED project's tasks.start is refused untrusted_project with NO native dialog; (d) a trusted
// project's tasks.start with a real worker reaches the native dialog; (a) a tier-4 call the ending document posts as it unloads
// draws no dialog (an observation: its delivery is not proven here; the accept guard is pinned at unit level); (c) a push whose
// confirmation was SPENT asks main's trust.check after the spend, main answers false once the epoch ended, and the gate refuses
// the call E_CONFLICT untrusted. Main prints one line `AXIS_DESKTOP_PROJECTS <json>`.
import { PROBE_PRIVATE } from "./connect-probe.js";


export const PROJECTS_MARKER = "AXIS_DESKTOP_PROJECTS";

type Box = { readonly response: number };
interface NativeOptions {
  readonly signal: AbortSignal;
}

/** The scripted drawing (smoke only). Every press is scripted by the probe; nothing is drawn. */
export function createScriptedDialogs() {
  const picks: string[] = [];
  const presses: number[] = [];
  const drawn: string[] = [];
  let native = 0;
  let hold: ((response: number) => void) | undefined;
  let holding = false;
  let armed = false;
  let flipped = 0;
  /** What main's trust.check answered right after the lifetime ended (false proves the gate saw T3 flip). */
  let flipAnswer: boolean | undefined;
  return {
    pick: (path: string) => void picks.push(path),
    press: (index: number) => void presses.push(index),
    /** The next native confirmation is held until `release` (else it is answered Cancel at once). */
    holdNative: () => void (holding = true),
    release: (response: number) => (hold?.(response), (hold = undefined)),
    /** The next trust.check ends the window's lifetime before it is answered. */
    armTrustFlip: () => void (armed = true),
    stats: () => ({ native, flipped, flipAnswer, drawn: [...drawn] }),
    showOpenDialog: async (): Promise<{ canceled: boolean; filePaths: string[] }> => {
      drawn.push("picker");
      const p = picks.shift();
      return p === undefined ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [p] };
    },
    showProjectBox: async (_w: unknown, o: { readonly message: string }): Promise<Box> => (drawn.push(o.message), { response: presses.shift() ?? 0 }),
    showNativeBox: (_w: unknown, o: NativeOptions): Promise<Box> => {
      native++;
      drawn.push("native");
      if (!holding) return Promise.resolve({ response: 0 });
      holding = false;
      return new Promise((resolve) => {
        hold = (response) => resolve({ response });
        o.signal.addEventListener("abort", () => resolve({ response: 0 }), { once: true });
      });
    },
    /** Wraps main's `trust.check` answer: once armed, the window's lifetime ends first (`end`), then the real state answers. */
    trustCheck:
      (live: (windowId: string, epoch: number | undefined) => boolean, end: (windowId: string) => void) =>
      (windowId: string, epoch: number | undefined): boolean => {
        if (!armed) return live(windowId, epoch);
        armed = false;
        flipped++;
        end(windowId);
        flipAnswer = live(windowId, epoch);
        return flipAnswer;
      },
  };
}
export type ScriptedDialogs = ReturnType<typeof createScriptedDialogs>;

/** Evaluated in the page: one project action, resolving its answer. */
const pageAction = (nonce: string, action: string, projectId?: string): string => `new Promise((res) => {
  ${PROBE_PRIVATE}
  const t = setTimeout(() => res({ timeout: true }), 30000);
  answers.addEventListener("answer", function on(e) {
    const d = e.detail;
    if (d.channel !== "axis:projectActionResult" || !d.data || d.data.nonce !== ${JSON.stringify(nonce)}) return;
    clearTimeout(t); answers.removeEventListener("answer", on); res(d.data);
  });
  window.axis.projectAction(${JSON.stringify(nonce)}, ${JSON.stringify(action)}${projectId === undefined ? "" : `, ${JSON.stringify(projectId)}`});
})`;

/** Evaluated in the page: connect once and keep the port as `window.__axisP`, with the contracts the probe calls. */
// Main's answers arrive on the document's private port (PROBE_PRIVATE, connect-probe.ts); the probe page has no bridge.
const PAGE_CONNECT = `new Promise((res) => {
  const n = "pj-" + Math.random().toString(36).slice(2, 10);
  ${PROBE_PRIVATE}
  const t = setTimeout(() => res({ timeout: true }), 20000);
  answers.addEventListener("answer", function on(e) {
    const d = e.detail;
    if (d.channel !== "axis:connectResult" || !d.data || d.data.nonce !== n) return;
    answers.removeEventListener("answer", on);
    const port = d.ports[0];
    if (!port) { clearTimeout(t); res({ connect: d.data.error || "no_port" }); return; }
    window.__axisP = port; window.__axisWait = new Map();
    port.onmessage = (m) => {
      const v = typeof m.data === "string" ? JSON.parse(m.data) : m.data;
      if (v && v.type === "welcome") { clearTimeout(t); res({ ok: true }); return; }
      if (v && v.type === "hello-rejected") { clearTimeout(t); res({ hello: "rejected" }); return; }
      const w = v && window.__axisWait.get(v.id);
      if (w) { window.__axisWait.delete(v.id); w(v); }
    };
    port.start();
    port.postMessage({ type: "hello", protocolVersions: [1], contracts: ["axis.tasks", "axis.worktrees", "axis.git", "axis.approvals", "axis.agents"].map((id) => ({ id, versions: [1] })) });
  });
  window.axis.connect(n);
})`;

/** Evaluated in the page: one request on the kept port; its answer, or a timeout. */
const pageCall = (id: string, contract: string, method: string, payload: unknown, key?: string, ms = 20000): string => `new Promise((res) => {
  const t = setTimeout(() => res({ timeout: true }), ${ms});
  window.__axisWait.set(${JSON.stringify(id)}, (v) => { clearTimeout(t); res({ ok: v.ok, code: v.error && v.error.code, details: v.error && v.error.details, result: v.result }); });
  const req = { v: 1, id: ${JSON.stringify(id)}, contract: ${JSON.stringify(contract)}, contractVersion: 1, method: ${JSON.stringify(method)}, payload: ${JSON.stringify(payload)} };
  ${key === undefined ? "" : `req.idempotencyKey = ${JSON.stringify(key)};`}
  try { window.__axisP.postMessage(req); } catch { clearTimeout(t); res({ closed: true }); }
})`;

/** Evaluated in the page: as it unloads, the document posts one tier-4 call on its kept port (case a). */
const pageOnUnload = (payload: unknown, key: string): string => `addEventListener("pagehide", () => {
  try { window.__axisP.postMessage({ v: 1, id: "unload-1", contract: "axis.tasks", contractVersion: 1, method: "start", payload: ${JSON.stringify(payload)}, idempotencyKey: ${JSON.stringify(key)} }); } catch {}
}); true`;

export interface ProjectsProbeDeps {
  readonly contents: { executeJavaScript(code: string): Promise<unknown>; reload(): void; once(event: "did-finish-load", listener: () => void): unknown };
  readonly focus: () => void;
  readonly scripted: ScriptedDialogs;
  readonly repos: { readonly untrusted: string; readonly trusted: string };
  readonly backend: string;
  readonly daemonReady: () => boolean;
  readonly events: () => ReadonlyArray<Record<string, unknown>>;
  readonly newKey: () => string;
  readonly wait: (ms: number) => Promise<void>;
}

export async function runProjectsProbe(d: ProjectsProbeDeps): Promise<Record<string, unknown>> {
  const { contents, scripted: s, wait } = d;
  const r: Record<string, unknown> = { backend: d.backend };
  const js = (code: string): Promise<Record<string, unknown>> => contents.executeJavaScript(code) as Promise<Record<string, unknown>>;
  const until = async (cond: () => boolean, ms: number): Promise<boolean> => {
    const end = Date.now() + ms;
    while (!cond() && Date.now() < end) await wait(100);
    return cond();
  };
  const reload = async (): Promise<void> => {
    const loaded = new Promise<void>((resolve) => void contents.once("did-finish-load", () => resolve()));
    contents.reload();
    await loaded;
    await wait(500);
  };
  const add = async (path: string, press: number, nonce: string): Promise<{ add: unknown; status: Record<string, unknown> }> => {
    d.focus();
    s.pick(path);
    s.press(press);
    const added = await js(pageAction(nonce, "add"));
    return { add: added["outcome"], status: await js(pageAction(`${nonce}-s`, "status")) };
  };
  const task = async (projectId: unknown, n: string): Promise<{ taskId: string; seq: number }> => {
    const c = await js(pageCall(`create-${n}`, "axis.tasks", "create", { projectId, title: `Smoke ${n}`, body: "probe" }, d.newKey()));
    const t = (c["result"] as { task?: { taskId: string; lastSeq: number } } | undefined)?.task;
    return { taskId: t?.taskId ?? "missing", seq: t?.lastSeq ?? 1 };
  };
  const start = (t: { taskId: string; seq: number }, n: string, worker = "w-none") => js(pageCall(`start-${n}`, "axis.tasks", "start", { taskId: t.taskId, worker, seq: t.seq, promptDigest: "0".repeat(64) }, d.newKey()));

  r.daemonReady = await until(d.daemonReady, 60_000);
  r.connect = await js(PAGE_CONNECT);
  // (b) an untrusted project: refused before any dialog.
  const u = await add(d.repos.untrusted, 1, "pu");
  r.untrusted = u;
  const ut = await task(u.status["projectId"], "u");
  const nativeBefore = s.stats().native;
  r.b = { start: await start(ut, "u"), native: s.stats().native - nativeBefore };
  // (d) a trusted project's tasks.start reaches the native dialog (answered Cancel).
  const t = await add(d.repos.trusted, 2, "pt");
  r.trusted = t;
  const tt = await task(t.status["projectId"], "t");
  // A worker the handler would use: a composer agent whose home is a worktree of the trusted project.
  const home = await js(pageCall("home", "axis.worktrees", "create", { projectId: t.status["projectId"], name: "Worker home" }, d.newKey()));
  const agent = await js(pageCall("agent", "axis.agents", "create", { projectId: t.status["projectId"], name: "Planner", launch: { kind: "composer", connection: "conn", modelId: "m", mode: "agent" }, home: { existing: (home["result"] as { id?: string } | undefined)?.id } }, d.newKey()));
  const workerId = (agent["result"] as { agent?: { id: string } } | undefined)?.agent?.id ?? "missing";
  const nativeD = s.stats().native;
  const dStart = await start(tt, "t", workerId);
  await until(() => s.stats().native > nativeD, 20_000);
  r.d = { home: home["ok"], agent: agent["ok"], start: dStart, native: s.stats().native - nativeD };
  // (a) the ending document posts a tier-4 call as it unloads: no dialog is drawn for it.
  await js(pageOnUnload({ taskId: tt.taskId, worker: "w-none", seq: tt.seq, promptDigest: "0".repeat(64) }, d.newKey()));
  const nativeA = s.stats().native;
  await reload();
  await wait(1500);
  r.a = { native: s.stats().native - nativeA };
  // The new document starts unbound: it opens the trusted project again and connects.
  r.connect2 = await js(PAGE_CONNECT);
  r.reopen = await js(pageAction("po", "open", t.status["projectId"] as string));
  // (c) a push: plan, challenge, resolve, the native confirmation SPENT, then the retry, whose trust.check ends the lifetime.
  const ws = await js(pageCall("ws", "axis.worktrees", "create", { projectId: t.status["projectId"], name: "Smoke push" }, d.newKey()));
  const wsId = (ws["result"] as { id?: string } | undefined)?.id;
  const plan = await js(pageCall("plan", "axis.git", "pushPlan", { workspaceId: wsId, remote: "origin" }));
  const p = plan["result"] as { tip?: string; digest?: string } | undefined;
  const request = { workspaceId: wsId, remote: "origin", confirmedPlan: { tip: p?.tip, digest: p?.digest } };
  const key = d.newKey();
  s.holdNative();
  const nativeC = s.stats().native;
  const asked = await js(pageCall("push-1", "axis.git", "push", request, key));
  const challenge = (asked["details"] as { challenge?: { challengeId: string; digest: string } } | undefined)?.challenge;
  const shown = await until(() => s.stats().native > nativeC, 20_000);
  const resolved = await js(pageCall("resolve", "axis.approvals", "resolve", { challengeId: challenge?.challengeId, decision: "approve", digest: challenge?.digest }));
  s.release(1); // Confirm: the native confirmation is answered true and the approval is spendable
  await wait(1000);
  s.armTrustFlip();
  const retried = await js(pageCall("push-2", "axis.git", "push", { ...request, approval: { challengeId: challenge?.challengeId } }, key, 10_000));
  r.c = { ws: ws["ok"], plan: plan["ok"], asked: asked["code"], shown, resolved: resolved["ok"], retried, flipped: s.stats().flipped, flipAnswer: s.stats().flipAnswer };
  r.nativeTotal = s.stats().native;
  r.drawn = s.stats().drawn;
  r.events = d.events().filter((e) => e["kind"] === "native" || e["kind"] === "window_gone" || e["kind"] === "projects");
  return r;
}
