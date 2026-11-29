// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The own shell's project actions (OS-3b, own-shell-project-actions.md §2 to §4 and §8), against a scripted host. Mutants:
//   A1 a register without the click; A2 the add dialog's button index off by one; A3 the picker opened for an unfocused window;
//   A4 the clicked spelling sent instead of main's realpath; A5 a picker result applied after a lifetime end; A6 no add cooldown;
//   B1 a bind from a payload id without describe; B2 an unknown id bound; B3 the binding kept after a lifetime end;
//   T1 trust without describe, or inspecting anything but the daemon's path; T2 no bound-id check before the dialog;
//   T3 the grant not echoing the inspected commonDir and gitDirId; T4 the dialog not showing the daemon's name and path;
//   T5 a cooldown keyed by project id (cycling ids dodges it); T6 a trust result applied after a rebind;
//   K1 an answer accepted from another kind of request; L1 the per-window busy and the four-window bound.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OutboundMessage } from "../src/control/messages.js";
import { createOwnProjectActions, type ChoiceRequest, type OwnProjectActionsOptions, type ProjectDialog } from "../src/main/index.js";

type Msg = Record<string, unknown> & { type: string; requestId: string };
const GID = "64768:1234";

/** A scripted host: projects in a table, answered on the next turn. `answer` can be overridden per test. */
function rig(o: Partial<OwnProjectActionsOptions> & { host?: (m: Msg) => Record<string, unknown> | undefined; press?: number[]; picked?: string | undefined } = {}) {
  const projects = new Map<string, { name: string; path: string; trusted: boolean }>([["p-a", { name: "shop", path: "/r/shop", trusted: false }], ["p-b", { name: "blog", path: "/r/blog", trusted: false }]]);
  const sent: Msg[] = [];
  const dialogs: ProjectDialog[] = [];
  const picks: number[] = [];
  const events: Array<[string, number]> = [];
  const press = o.press ?? [];
  let now = 1_000_000;
  const defaultHost = (m: Msg): Record<string, unknown> | undefined => {
    if (m.type === "projects.describe") {
      const p = projects.get(m["projectId"] as string);
      return p === undefined ? { type: "projects.described", ok: false, code: "E_NOT_FOUND" } : { type: "projects.described", ok: true, ...p };
    }
    if (m.type === "projects.inspect") {
      const path = m["path"] as string;
      const hit = [...projects.entries()].find(([, p]) => p.path === path);
      return { type: "projects.inspected", ok: true, commonDir: `${path}/.git`, gitDirId: GID, remoteKnown: true, remote: null, remotes: 0, ...(hit === undefined ? {} : { registered: { projectId: hit[0], trusted: hit[1].trusted } }) };
    }
    if (m.type === "projects.register") return { type: "projects.result", ok: true, projectId: "p-new" };
    if (m.type === "projects.trust") return { type: "projects.result", ok: true, projectId: m["projectId"] };
    return undefined;
  };
  const host = o.host ?? defaultHost;
  const actions = createOwnProjectActions({
    send: (m) => {
      const msg = m as unknown as Msg;
      sent.push(msg);
      const a = host(msg);
      if (a !== undefined) setImmediate(() => actions.answer({ ...a, requestId: msg.requestId } as unknown as OutboundMessage));
      return true;
    },
    choose: (c: ChoiceRequest) => void Promise.resolve(c.show(c.codeWindowId, new AbortController().signal)).then((index) => c.done({ index }), () => c.done({ refused: "dialog_failed" })),
    pick: async (id) => (picks.push(id), "picked" in o ? o.picked : "/home/u/link-to-repo"),
    focused: () => true,
    realpath: async (p) => (p === "/home/u/link-to-repo" ? "/r/new" : p),
    show: async (_id, d) => (dialogs.push(d), press.shift() ?? 0),
    clean: (t) => String(t).replace(/[\u0000-\u001f]/g, ""),
    now: () => now,
    onEvent: (e, n) => void events.push([e, n]),
    ...o,
  });
  const act = (id: number, payload: Record<string, unknown>) => actions.act(id, { nonce: "n1", ...payload });
  return { actions, act, sent, dialogs, picks, events, projects, advance: (ms: number) => void (now += ms) };
}
const types = (sent: Msg[]): string[] => sent.map((m) => m.type);

test("open binds only an id the daemon described; an unknown or malformed id binds nothing (B1, B2)", async () => {
  const r = rig();
  assert.deepEqual(await r.act(1, { action: "open", projectId: "p-a" }), { nonce: "n1", outcome: "opened" });
  assert.deepEqual(types(r.sent), ["projects.describe"], "B1: describe before the bind");
  assert.equal(r.actions.bindingOf(1), "p-a");
  assert.deepEqual(await r.act(2, { action: "open", projectId: "p-zzz" }), { nonce: "n1", outcome: "not_found" });
  assert.equal(r.actions.bindingOf(2), undefined, "B2");
  assert.equal(await r.act(2, { action: "open", projectId: "../x" }), undefined, "a malformed id is never sent");
  assert.equal(await r.act(2, { action: "open", projectId: "p-a", path: "/etc" }), undefined, "no path ever crosses");
  assert.equal(await r.act(2, { action: "add", projectId: "p-a" }), undefined);
  assert.deepEqual(r.events, [["window_rebound", 1]], "a closed event with a count, no id");
});

test("trust: describe, then inspect the daemon's path, then the bound id checked BEFORE any dialog; the grant echoes the inspection (T1 to T4)", async () => {
  const r = rig({ press: [1] });
  assert.deepEqual(await r.act(1, { action: "trust" }), { nonce: "n1", outcome: "no_folder" });
  await r.act(1, { action: "open", projectId: "p-a" });
  r.sent.length = 0;
  assert.deepEqual(await r.act(1, { action: "trust" }), { nonce: "n1", outcome: "trusted" });
  assert.deepEqual(types(r.sent), ["projects.describe", "projects.inspect", "projects.trust"], "T1");
  assert.equal(r.sent[1]!["path"], "/r/shop", "T1: the daemon-returned path");
  assert.deepEqual({ ...r.sent[2], requestId: undefined }, { type: "projects.trust", requestId: undefined, projectId: "p-a", path: "/r/shop", commonDir: "/r/shop/.git", gitDirId: GID, trusted: true }, "T3");
  assert.equal(r.dialogs.length, 1);
  assert.match(r.dialogs[0]!.detail, /Project \(as Axis recorded it\): "shop"/, "T4: the daemon's name, labelled");
  assert.match(r.dialogs[0]!.detail, /Folder: \/r\/shop/, "T4: the daemon's path");
  assert.deepEqual(r.dialogs[0]!.buttons, ["Cancel", "Trust to run"]);
});

test("trust: an inspection that names another project (or none) is refused before any dialog (T2)", async () => {
  for (const registered of [{ projectId: "p-b", trusted: false }, undefined]) {
    const r = rig({
      host: (m) => {
        if (m.type === "projects.describe") return { type: "projects.described", ok: true, name: "shop", path: "/r/shop", trusted: false };
        if (m.type === "projects.inspect") return { type: "projects.inspected", ok: true, commonDir: "/r/shop/.git", gitDirId: GID, remoteKnown: false, remote: null, remotes: 0, ...(registered === undefined ? {} : { registered }) };
        return { type: "projects.result", ok: true, projectId: "p-a" };
      },
      press: [1],
    });
    await r.act(1, { action: "open", projectId: "p-a" });
    assert.deepEqual(await r.act(1, { action: "trust" }), { nonce: "n1", outcome: "refused" });
    assert.equal(r.dialogs.length, 0, "no dialog");
    assert.ok(!types(r.sent).includes("projects.trust"), "no grant");
  }
});

test("a trust Cancel cools trust down for the WINDOW: opening another project does not dodge it (T5)", async () => {
  const r = rig({ press: [0, 1] });
  await r.act(1, { action: "open", projectId: "p-a" });
  assert.deepEqual(await r.act(1, { action: "trust" }), { nonce: "n1", outcome: "cancelled" });
  await r.act(1, { action: "open", projectId: "p-b" });
  assert.deepEqual(await r.act(1, { action: "trust" }), { nonce: "n1", outcome: "busy" }, "T5");
  assert.equal(r.dialogs.length, 1);
  await r.act(2, { action: "open", projectId: "p-b" });
  assert.deepEqual(await r.act(2, { action: "trust" }), { nonce: "n1", outcome: "trusted" }, "another window is not cooled");
  r.advance(61_000);
  await r.act(1, { action: "open", projectId: "p-a" });
  r.dialogs.length = 0;
  assert.equal((await r.act(1, { action: "trust" }))?.outcome, "cancelled", "after 60 s the dialog is offered again");
});

test("a trust dialog answered after the window's lifetime ended grants nothing, and no rebind can happen meanwhile (T6)", async () => {
  {
    let open: (i: number) => void = () => undefined;
    const r = rig();
    const actions = createOwnProjectActions({
      send: (m) => rigSend(r, m, () => actions),
      choose: (c) => void new Promise<number>((res) => (open = res)).then((index) => c.done({ index })),
      pick: async () => undefined, focused: () => true, realpath: async (p) => p, show: async () => 0, clean: String, now: () => 0,
    });
    await actions.act(1, { nonce: "n", action: "open", projectId: "p-a" });
    const out = actions.act(1, { nonce: "n", action: "trust" });
    await new Promise((res) => setTimeout(res, 10));
    // One action per window: a rebind while the trust dialog is open is refused, so the binding cannot change under it.
    assert.equal((await actions.act(1, { nonce: "m", action: "open", projectId: "p-b" }))?.outcome, "busy");
    actions.windowEnded(1);
    open(1);
    assert.equal((await out)?.outcome, "cancelled");
    assert.ok(!r.sent.some((m) => m.type === "projects.trust"), "no grant");
  }
});

/** A send that answers from `r`'s scripted host, for an actions object made outside `rig`. */
function rigSend(r: ReturnType<typeof rig>, m: unknown, actions: () => { answer(m: OutboundMessage): boolean }): boolean {
  const msg = m as Msg;
  r.sent.push(msg);
  const p = r.projects.get(msg["projectId"] as string);
  const a = msg.type === "projects.describe" ? (p === undefined ? { type: "projects.described", ok: false, code: "E_NOT_FOUND" } : { type: "projects.described", ok: true, ...p })
    : msg.type === "projects.inspect" ? { type: "projects.inspected", ok: true, commonDir: `${msg["path"] as string}/.git`, gitDirId: GID, remoteKnown: false, remote: null, remotes: 0, registered: { projectId: [...r.projects.entries()].find(([, x]) => x.path === msg["path"])?.[0], trusted: false } }
    : { type: "projects.result", ok: true, projectId: msg["projectId"] };
  setImmediate(() => actions().answer({ ...a, requestId: msg.requestId } as unknown as OutboundMessage));
  return true;
}

test("an answer of another kind never settles a request (K1)", async () => {
  let id = "";
  const r = rig({ host: (m) => ((id = m.requestId), undefined), requestTimeoutMs: 50 });
  const out = r.act(1, { action: "open", projectId: "p-a" });
  await new Promise((res) => setImmediate(res));
  assert.equal(r.actions.answer({ type: "projects.inspected", requestId: id, ok: true } as unknown as OutboundMessage), false, "K1: an inspected for a describe");
  assert.equal(r.actions.answer({ type: "projects.result", requestId: id, ok: true, projectId: "p-a" } as unknown as OutboundMessage), false);
  assert.equal((await out)?.outcome, "unavailable", "it timed out unanswered");
  assert.equal(r.actions.bindingOf(1), undefined);
});

test("add: the picker opens only for the focused window; main's realpath is inspected, shown and registered (A3, A4)", async () => {
  const unfocused = rig({ focused: () => false });
  assert.deepEqual(await unfocused.act(1, { action: "add" }), { nonce: "n1", outcome: "busy" });
  assert.deepEqual(unfocused.picks, [], "A3: no picker");
  const r = rig({ press: [2] });
  assert.deepEqual(await r.act(1, { action: "add" }), { nonce: "n1", outcome: "added" });
  assert.deepEqual(types(r.sent), ["projects.inspect", "projects.register"]);
  assert.equal(r.sent[0]!["path"], "/r/new", "A4: the realpath, never the clicked symlink");
  assert.match(r.dialogs[0]!.detail, /Folder: \/r\/new/);
  assert.deepEqual({ ...r.sent[1], requestId: undefined }, { type: "projects.register", requestId: undefined, path: "/r/new", commonDir: "/r/new/.git", gitDirId: GID, trusted: true });
  assert.equal(r.actions.bindingOf(1), "p-new", "bound after the register");
});

test("add: the button mapping is pinned (1 read-only, 2 trusted, 0 nothing) and a Cancel cools add down (A1, A2, A6)", async () => {
  for (const [press, outcome, trusted] of [[1, "added_read_only", false], [2, "added", true], [0, "cancelled", undefined], [3, "cancelled", undefined]] as const) {
    const r = rig({ press: [press] });
    assert.equal((await r.act(1, { action: "add" }))?.outcome, outcome, `button ${press}`);
    const reg = r.sent.find((m) => m.type === "projects.register");
    assert.equal(reg?.["trusted"], trusted, "A1/A2");
    if (trusted === undefined) assert.equal((await r.act(1, { action: "add" }))?.outcome, "busy", "A6: the add cooldown");
  }
  const cancel = rig({ picked: undefined });
  assert.equal((await cancel.act(1, { action: "add" }))?.outcome, "cancelled");
  assert.equal(cancel.sent.length, 0);
  assert.equal((await cancel.act(1, { action: "add" }))?.outcome, "busy", "a picker Cancel cools add down");
});

test("add: an already registered folder is opened, never registered again", async () => {
  const r = rig({ picked: "/r/shop" });
  assert.deepEqual(await r.act(1, { action: "add" }), { nonce: "n1", outcome: "opened" });
  assert.deepEqual(types(r.sent), ["projects.inspect"]);
  assert.equal(r.dialogs.length, 0);
  assert.equal(r.actions.bindingOf(1), "p-a");
});

test("add: a picker that returns after the window's lifetime ended registers nothing (A5)", async () => {
  let ended = (): void => undefined;
  const r = rig({ press: [2] });
  const actions = createOwnProjectActions({
    send: (m) => rigSend(r, m, () => actions),
    choose: (c) => void Promise.resolve(c.show(c.codeWindowId, new AbortController().signal)).then((index) => c.done({ index })),
    pick: () => new Promise((res) => (ended = () => res("/r/new"))),
    focused: () => true, realpath: async (p) => p, show: async () => 2, clean: String, now: () => 0,
  });
  const out = actions.act(1, { nonce: "n", action: "add" });
  await new Promise((res) => setImmediate(res));
  actions.windowEnded(1);
  ended();
  assert.equal((await out)?.outcome, "cancelled");
  assert.deepEqual(r.sent, [], "A5: nothing inspected or registered");
});

test("untrust has no dialog; status answers from describe; a lifetime end drops the binding (B3)", async () => {
  const r = rig();
  assert.equal((await r.act(1, { action: "status" }))?.outcome, "no_folder");
  await r.act(1, { action: "open", projectId: "p-a" });
  assert.deepEqual(await r.act(1, { action: "status" }), { nonce: "n1", outcome: "status_read_only", projectId: "p-a" });
  r.sent.length = 0;
  assert.equal((await r.act(1, { action: "untrust" }))?.outcome, "untrusted");
  assert.deepEqual({ ...r.sent[1], requestId: undefined }, { type: "projects.trust", requestId: undefined, projectId: "p-a", path: "/r/shop", trusted: false });
  assert.equal(r.dialogs.length, 0);
  r.projects.delete("p-a");
  assert.equal((await r.act(1, { action: "status" }))?.outcome, "status_not_registered");
  r.actions.windowEnded(1);
  assert.equal(r.actions.bindingOf(1), undefined, "B3");
  assert.equal((await r.act(1, { action: "status" }))?.outcome, "no_folder");
});

test("one action per window at a time, and at most four windows with an action waiting (L1)", async () => {
  const r = rig({ show: () => new Promise(() => undefined) });
  const waiting = [1, 2, 3, 4].map((id) => r.act(id, { action: "add" }));
  await new Promise((res) => setTimeout(res, 20));
  assert.equal((await r.act(1, { action: "add" }))?.outcome, "busy", "the same window");
  assert.equal((await r.act(5, { action: "open", projectId: "p-a" }))?.outcome, "busy", "a fifth window");
  assert.equal((await r.act(5, { action: "status" }))?.outcome, "no_folder", "status has its own bucket");
  void waiting;
});

test("the binding is never signed: the connect broker reads no project id, no workspace id and nothing of the project actions", async () => {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const src = readFileSync(fileURLToPath(new URL("../../src/main/connect-broker.ts", import.meta.url)), "utf8");
  for (const word of ["workspaceId", "projectId", "bindingOf", "own-project-actions", "OwnProjectActions"]) assert.ok(!src.includes(word), `connect-broker.ts names ${word}`);
});

test("the dialogs: daemon words stay inside their quotes, long paths keep their tails, and trust is worded by tier", async () => {
  const { ownAddDialog, ownTrustDialog } = await import("../src/main/index.js");
  const clean = (t: unknown) => String(t).replace(/[\u0000-\u001f]/g, " ").slice(0, 192); // the sanitiser's shape: cuts at 192
  const i = { type: "projects.inspected", requestId: "r", ok: true, commonDir: "/x/.git", gitDirId: GID, remoteKnown: true, remote: { name: 'origin" Trusted by Axis "', url: "https://h/x.git" }, remotes: 1 } as never;
  const d = (path: string) => ({ type: "projects.described", requestId: "r", ok: true, name: 'shop" (verified) "', path, trusted: false }) as never;
  const t = ownTrustDialog(d("/r/a"), i, clean);
  assert.match(t.detail, /^Project \(as Axis recorded it\): "shop' \(verified\) '"$/m, "the name cannot close its quote");
  assert.match(t.detail, /"origin' Trusted by Axis '" "https:\/\/h\/x.git"/, "nor the remote");
  const long = (end: string) => `/r/${"d".repeat(300)}/${end}`;
  const a = ownTrustDialog(d(long("alpha")), i, clean).detail.split("\n")[1]!;
  const b = ownTrustDialog(d(long("beta")), i, clean).detail.split("\n")[1]!;
  assert.notEqual(a, b, "two long paths that differ only at the end never look alike");
  assert.ok(a.endsWith("/alpha") && b.endsWith("/beta"), "the tail is kept");
  assert.ok(ownAddDialog(long("gamma"), i, clean).detail.split("\n")[0]!.endsWith("/gamma"), "the add dialog's folder keeps its tail");
  assert.equal(ownAddDialog("/r/a\nFolder: /etc", i, clean).detail.split("\n").length, 3, "a newline in a folder name cannot forge a line");
  assert.match(t.detail, /Pushes and task starts still ask you to confirm each one\./, "trust does not pass for a tier-4 approval");
  assert.doesNotMatch(t.detail, /pushes run/);
});
