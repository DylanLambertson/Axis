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
function rig(o: Partial<OwnProjectActionsOptions> & { host?: (m: Msg) => Record<string, unknown> | undefined; press?: number[]; picked?: string | undefined; hold?: string[] } = {}) {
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
  /** Messages of a held type wait here until `respond` answers them (as the default host would). */
  const held: Msg[] = [];
  const actions = createOwnProjectActions({
    send: (m) => {
      const msg = m as unknown as Msg;
      sent.push(msg);
      if (o.hold?.includes(msg.type) === true) return void held.push(msg), true;
      const a = host(msg);
      if (a !== undefined) setImmediate(() => actions.answer({ ...a, requestId: msg.requestId } as unknown as OutboundMessage));
      return true;
    },
    choose: (c: ChoiceRequest) => void Promise.resolve(c.show(c.codeWindowId, new AbortController().signal)).then((index) => c.done({ index }), () => c.done({ refused: "dialog_failed" })),
    pick: async (id) => (picks.push(id), "picked" in o ? o.picked : "/home/u/link-to-repo"),
    focused: () => true,
    realpath: async (p) => (p === "/home/u/link-to-repo" ? "/r/new" : p),
    show: async (_id, d) => (dialogs.push(d), press.shift() ?? 0),
    now: () => now,
    onEvent: (e, n) => void events.push([e, n]),
    ...o,
  });
  const act = (id: number, payload: Record<string, unknown>) => actions.act(id, { nonce: "n1", ...payload });
  const respond = (m: Msg): boolean => actions.answer({ ...defaultHost(m), requestId: m.requestId } as unknown as OutboundMessage);
  return { actions, act, sent, dialogs, picks, events, projects, held, respond, advance: (ms: number) => void (now += ms) };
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
      pick: async () => undefined, focused: () => true, realpath: async (p) => p, show: async () => 0, now: () => 0,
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
    focused: () => true, realpath: async (p) => p, show: async () => 2, now: () => 0,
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

test("the dialogs: look-alike paths and names never look alike, daemon words stay in their quotes, trust is worded by tier (B1)", async () => {
  const { ownAddDialog, ownTrustDialog, visibleText } = await import("../src/main/index.js");
  const i = (remote = { name: "origin", url: "https://h/x.git" }) => ({ type: "projects.inspected", requestId: "r", ok: true, commonDir: "/x/.git", gitDirId: GID, remoteKnown: true, remote, remotes: 1 }) as never;
  const d = (path: string, name = "shop") => ({ type: "projects.described", requestId: "r", ok: true, name, path, trusted: false }) as never;
  const folderLine = (path: string) => ownTrustDialog(d(path), i()).detail.split("\n")[1]!;
  // The reviewer's three pairs: a long path differing only at its tail, a zero-width character, a double space.
  const pairs: Array<[string, string]> = [
    [`/r/${"d".repeat(220)}/good/app`, `/r/${"d".repeat(220)}/evil/app`],
    ["/r/my\u200bapp", "/r/myapp"],
    ["/r/my  app", "/r/my app"],
    ["/r/my\u00a0app", "/r/my app"],
    ["/r/my\u3164app", "/r/myapp"],
    ["/r/app ", "/r/app"],
  ];
  for (const [a, b] of pairs) {
    assert.notEqual(folderLine(a), folderLine(b), `${JSON.stringify(a)} vs ${JSON.stringify(b)} must not look alike`);
    assert.notEqual(ownAddDialog(a, i()).detail.split("\n")[0], ownAddDialog(b, i()).detail.split("\n")[0], "the add dialog too");
  }
  assert.ok(folderLine(pairs[0]![0]).endsWith("/good/app"), "the tail is kept");
  assert.match(folderLine("/r/my\u200bapp"), /my\\u\{200b\}app/, "a zero-width character is shown, escaped");
  assert.match(folderLine("/r/my  app"), /my \\u\{20\}app/, "a second space is shown, escaped");
  assert.match(folderLine("/r/my\u3164app"), /my\\u\{3164\}app/, "an invisible filler is shown, escaped");
  assert.match(folderLine("/r/my\u00a0app"), /my\\u\{a0\}app/, "a non-ASCII space is shown, escaped");
  // A newline or a quote cannot forge a line or close main's quote: in the name and in the remote.
  assert.equal(ownAddDialog("/r/a\nFolder: /etc", i()).detail.split("\n").length, 3);
  const t = ownTrustDialog(d("/r/a", 'shop" (verified) "'), i({ name: 'origin" and 3 more "', url: "https://h/x.git\nFolder: /etc" }));
  assert.equal(t.detail.split("\n").length, 4, "four lines, no forged one");
  assert.match(t.detail, /^Project \(as Axis recorded it\): "shop\\u\{22\} \(verified\) \\u\{22\}"$/m, "the name cannot close its quote");
  assert.match(t.detail, /name "origin\\u\{22\} and 3 more \\u\{22\}", URL "https:\/\/h\/x\.git\\u\{a\}Folder: \/etc"/, "nor the remote");
  assert.equal(visibleText("plain path/ok", 180), "plain path/ok", "ordinary text is unchanged");
  assert.match(t.detail, /Pushes and task starts still ask you to confirm each one\./, "trust does not pass for a tier-4 approval");
  assert.doesNotMatch(t.detail, /pushes run/);
});

// Review 1. B2: the picker is the queue's UNBOUNDED choice and the dialogs are not; M2: focus again when the picker is drawn;
// M3: the rates, the in-flight bound, the cooldown after an expiry and its length, the life checks, dispose.
const tick = (): Promise<void> => new Promise((res) => setImmediate(res));

test("B2: add's picker is pushed as the queue's unbounded choice; the add and trust dialogs are bounded", async () => {
  const pushed: Array<boolean | undefined> = [];
  const r = rig({ press: [1, 1], choose: (c) => (pushed.push(c.unbounded), void Promise.resolve(c.show(c.codeWindowId, new AbortController().signal)).then((index) => c.done({ index }))) });
  assert.equal((await r.act(1, { action: "add" }))?.outcome, "added_read_only");
  await r.act(2, { action: "open", projectId: "p-a" });
  assert.equal((await r.act(2, { action: "trust" }))?.outcome, "trusted");
  assert.deepEqual(pushed, [true, undefined, undefined], "picker unbounded; the add and trust dialogs keep the 60 s bound");
});

test("B2, through the REAL queue: the add picker holds past 60 s against a real confirmation, which waits and is answered expired at its own 60 s", async () => {
  const { NativeQueue } = await import("../src/main/native-queue.js");
  let now = 0;
  const due: Array<{ fn: () => void; at: number; done: boolean }> = [];
  const advance = (ms: number): void => {
    now += ms;
    for (const d of due) if (!d.done && d.at <= now) (d.done = true), d.fn();
  };
  const drawn: string[] = [];
  const replies: Array<Record<string, unknown>> = [];
  const q = new NativeQueue({
    dialog: { confirm: async () => (drawn.push("confirm"), false) },
    codeWindowOf: (w) => (w === "w2" ? 2 : 1),
    now: () => now,
    timers: { set: (fn, ms) => (due.push({ fn, at: now + ms, done: false }), due.length - 1), clear: (h) => void (due[h as number]!.done = true) },
  });
  let pickDone: (p: string | undefined) => void = () => undefined;
  const r = rig({ choose: (c) => q.pushChoice(c), pick: () => new Promise((res) => (pickDone = res)), now: () => now });
  const out = r.act(1, { action: "add" });
  await tick();
  q.push({ challengeId: "c".repeat(43), proof: "p".repeat(43), windowId: "w2", summary: "Push" }, (m) => void replies.push(m as Record<string, unknown>));
  advance(61_000);
  await tick();
  assert.deepEqual(drawn, [], "no confirmation drawn alongside the open picker");
  assert.deepEqual(replies.map((m) => m["confirmed"]), [false], "the waiting confirmation was answered at its own 60 s (it does not fill the queue)");
  advance(540_000); // the picker's 10-minute cap
  assert.equal((await out)?.outcome, "expired", "a picker that never returns is answered at the cap");
  pickDone("/r/new");
  await tick();
  assert.equal(r.sent.length, 0, "the late pick is dropped: nothing inspected or registered");
});

test("M2: focus is checked again when the picker is drawn: an unfocused window draws nothing and is not cooled", async () => {
  const focus = [true, false, true, true]; // asked, drawn (lost meanwhile); then asked, drawn
  const r = rig({ focused: () => focus.shift() ?? true, press: [1] });
  assert.equal((await r.act(1, { action: "add" }))?.outcome, "busy");
  assert.deepEqual(r.picks, [], "no picker drawn for the unfocused window");
  assert.equal((await r.act(1, { action: "add" }))?.outcome, "added_read_only", "not cooled down: the next add is served");
  assert.deepEqual(r.picks, [1]);
});

test("M3: 6 actions and 20 statuses a minute per window, one status in flight", async () => {
  const r = rig();
  for (let k = 0; k < 6; k++) assert.equal((await r.act(1, { action: "open", projectId: "p-a" }))?.outcome, "opened");
  assert.equal((await r.act(1, { action: "open", projectId: "p-a" }))?.outcome, "busy", "the seventh in a minute");
  assert.equal((await r.act(2, { action: "open", projectId: "p-a" }))?.outcome, "opened", "per window");
  r.advance(60_001);
  assert.equal((await r.act(1, { action: "open", projectId: "p-a" }))?.outcome, "opened", "a minute later");
  for (let k = 0; k < 20; k++) assert.notEqual((await r.act(3, { action: "status" }))?.outcome, "busy");
  assert.equal((await r.act(3, { action: "status" }))?.outcome, "busy", "the 21st status in a minute");
  const slow = rig({ hold: ["projects.describe"] });
  const opened = slow.act(4, { action: "open", projectId: "p-a" });
  await tick();
  slow.respond(slow.held.shift()!);
  assert.equal((await opened)?.outcome, "opened");
  const first = slow.act(4, { action: "status" });
  await tick();
  assert.equal((await slow.act(4, { action: "status" }))?.outcome, "busy", "one status in flight per window");
  slow.respond(slow.held.shift()!);
  assert.equal((await first)?.outcome, "status_read_only");
});

test("M3: an EXPIRED add or trust dialog cools that action down for 60 s (still refused at 59 s)", async () => {
  for (const action of ["add", "trust"] as const) {
    let calls = 0;
    const r = rig({
      choose: (c) => {
        calls++;
        // add: the picker answers, then its dialog expires; trust: its dialog expires.
        if (c.unbounded === true) return void Promise.resolve(c.show(c.codeWindowId, new AbortController().signal)).then((index) => c.done({ index }));
        c.done({ refused: "expired" });
      },
    });
    if (action === "trust") await r.act(1, { action: "open", projectId: "p-a" });
    assert.equal((await r.act(1, { action }))?.outcome, "expired");
    r.advance(59_000);
    const before = calls;
    assert.equal((await r.act(1, { action }))?.outcome, "busy", `${action}: cooled down at 59 s`);
    assert.equal(calls, before, "nothing drawn");
    r.advance(2_000);
    assert.equal((await r.act(1, { action }))?.outcome, "expired", `${action}: offered again after 60 s`);
  }
});

test("M3: every life check: a lifetime end while a step is pending drops the result", async () => {
  // open: describe returns after the lifetime end: no binding.
  const o = rig({ hold: ["projects.describe"] });
  const opened = o.act(1, { action: "open", projectId: "p-a" });
  await tick();
  o.actions.windowEnded(1);
  o.respond(o.held.shift()!);
  assert.equal((await opened)?.outcome, "cancelled");
  assert.equal(o.actions.bindingOf(1), undefined, "the new document is never bound to the old one's project");
  // add: the inspect returns after the end: no dialog.
  const a = rig({ hold: ["projects.inspect"] });
  const added = a.act(1, { action: "add" });
  await new Promise((res) => setTimeout(res, 10));
  a.actions.windowEnded(1);
  a.respond(a.held.shift()!);
  assert.equal((await added)?.outcome, "cancelled");
  assert.equal(a.dialogs.length, 0, "no add dialog after the end");
  // add: the dialog is answered after the end: no register.
  let endIt = (): void => undefined;
  const b = rig({ show: async (_id, dlg) => (endIt(), dlg.buttons.length === 3 ? 2 : 0) });
  endIt = () => b.actions.windowEnded(1);
  assert.equal((await b.act(1, { action: "add" }))?.outcome, "cancelled");
  assert.ok(!b.sent.some((m) => m.type === "projects.register"), "no register after the end");
  // add: the register succeeds after the end: the truthful answer, no binding.
  const c = rig({ press: [2], hold: ["projects.register"] });
  const reg = c.act(1, { action: "add" });
  await new Promise((res) => setTimeout(res, 10));
  c.actions.windowEnded(1);
  c.respond(c.held.shift()!);
  assert.equal((await reg)?.outcome, "added", "the register happened: the answer says so");
  assert.equal(c.actions.bindingOf(1), undefined, "but the ended document is not bound");
  // trust: the inspect returns after the end: no dialog, no grant.
  const t = rig({ press: [1], hold: ["projects.inspect"] });
  await t.act(1, { action: "open", projectId: "p-a" });
  const trusted = t.act(1, { action: "trust" });
  await new Promise((res) => setTimeout(res, 10));
  t.actions.windowEnded(1);
  t.respond(t.held.shift()!);
  assert.equal((await trusted)?.outcome, "cancelled");
  assert.equal(t.dialogs.length, 0);
  assert.ok(!t.sent.some((m) => m.type === "projects.trust"));
});

test("M3: dispose settles every pending request at once; a same-id open logs no rebind", async () => {
  const r = rig({ hold: ["projects.describe"] });
  const pending = r.act(1, { action: "open", projectId: "p-a" });
  await tick();
  r.actions.dispose();
  assert.equal((await pending)?.outcome, "unavailable", "settled by dispose, not by the 15 s timeout");
  const s = rig();
  await s.act(1, { action: "open", projectId: "p-a" });
  await s.act(1, { action: "open", projectId: "p-a" });
  assert.deepEqual(s.events, [["window_rebound", 1]], "the same project again is no rebind");
});

test("the small ones: a closed window frees its busy flag; a queue no_window is cancelled; an already trusted project draws no dialog", async () => {
  let show: (() => void) | undefined;
  const r = rig({ choose: (c) => void (show = () => c.done({ index: 0 })) });
  void r.act(1, { action: "add" });
  await tick();
  r.actions.windowClosed(1);
  assert.notEqual((await Promise.race([r.act(1, { action: "status" }), Promise.resolve(undefined)]))?.outcome, "busy");
  const again = r.act(1, { action: "add" });
  await tick();
  assert.ok(show !== undefined, "a closed window's busy flag is gone: the next add reaches the queue");
  show?.();
  assert.equal((await again)?.outcome, "cancelled");
  const gone = rig({ choose: (c) => c.done({ refused: "no_window" }) });
  assert.equal((await gone.act(1, { action: "add" }))?.outcome, "cancelled", "the window went away: cancelled, not unavailable");
  const t = rig();
  t.projects.get("p-a")!.trusted = true;
  await t.act(1, { action: "open", projectId: "p-a" });
  assert.equal((await t.act(1, { action: "trust" }))?.outcome, "trusted");
  assert.equal(t.dialogs.length, 0, "no dialog for a project already trusted");
  assert.ok(!t.sent.some((m) => m.type === "projects.trust"), "and no second grant");
});
