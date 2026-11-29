// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A window's lifetime (OS-3.2, own-shell-main-seam.md §5). Mutants each test kills:
//   L1 a cross-document main-frame navigation not ending the epoch, or ending it only at commit; L2 a same-document or subframe
//   navigation ending it; L3 render-process-gone or destroyed not ending it; L4 window.gone carrying the new epoch instead of the
//   ended one; L5 the document recorded from anything but the main frame at did-navigate, or kept after an end; L6 closed not
//   ending the epoch before the registry entry goes; L7 an abandoned navigation leaving the window with no document; L8 a
//   throwing gone sender keeping the epoch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { APP_URL, WindowRegistry, type AppSender } from "@axis/desktop-main";
import { lifetimeEnder, liveInEpoch, trackWindowLifetime, windowInEpoch } from "../main/window-lifetime.js";

function rig(gone: (id: number, epoch: number) => void = () => {}) {
  const registry = new WindowRegistry();
  const entry = registry.add(5)!;
  const contentsListeners = new Map<string, Array<(...a: unknown[]) => void>>();
  const windowListeners = new Map<string, Array<() => void>>();
  const contents = {
    mainFrame: { processId: 9, frameToken: "A" } as { processId: number; frameToken: string; detached?: boolean } | null,
    on: (e: string, l: (...a: unknown[]) => void) => void contentsListeners.set(e, [...(contentsListeners.get(e) ?? []), l]),
  };
  const window = { on: (e: string, l: () => void) => void windowListeners.set(e, [...(windowListeners.get(e) ?? []), l]) };
  const sent: Array<[number, number]> = [];
  const events: string[] = [];
  trackWindowLifetime({ window, contents: contents as never, registry, id: entry.id, gone: (id, epoch) => (sent.push([id, epoch]), gone(id, epoch)), onEvent: (e, n) => void events.push(`${e}:${n}`) });
  const fire = (e: string, ...a: unknown[]): void => {
    for (const l of contentsListeners.get(e) ?? []) l(...a);
  };
  const closeWindow = (): void => {
    for (const l of windowListeners.get("closed") ?? []) l();
  };
  const sender = (token: string): AppSender => ({ webContentsId: 5, frameUrl: APP_URL, isMainFrame: true, destroyed: false, document: `9:${token}` });
  return { registry, id: entry.id, contents, fire, closeWindow, sent, events, sender };
}

test("did-navigate records the main frame's document; a reload ends the epoch at its START and the new document commits after", () => {
  const r = rig();
  assert.equal(r.registry.checkAppSender(r.sender("A")), "stale_document", "nothing before the first commit");
  r.fire("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  r.fire("did-navigate");
  assert.equal(r.registry.checkAppSender(r.sender("A")), r.id, "L5");
  const epoch = r.registry.epochOf(r.id)!;
  r.fire("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  assert.deepEqual(r.sent.at(-1), [r.id, epoch], "L1/L4: the ended epoch, at the start");
  assert.equal(r.registry.epochOf(r.id), epoch + 1);
  assert.equal(r.registry.checkAppSender(r.sender("A")), "stale_document", "L1: the old document's in-flight request, after the start");
  r.contents.mainFrame = { processId: 9, frameToken: "B" };
  r.fire("did-navigate");
  assert.equal(r.registry.checkAppSender(r.sender("B")), r.id, "the new document");
  assert.equal(r.registry.checkAppSender(r.sender("A")), "stale_document", "L5: the old one, still");
});

test("a same-document or subframe navigation ends nothing", () => {
  const r = rig();
  r.fire("did-navigate");
  const before = r.sent.length;
  r.fire("did-start-navigation", { isMainFrame: true, isSameDocument: true });
  r.fire("did-start-navigation", { isMainFrame: false, isSameDocument: false });
  assert.equal(r.sent.length, before, "L2");
  assert.equal(r.registry.checkAppSender(r.sender("A")), r.id);
  r.fire("did-start-navigation", { isMainFrame: true });
  assert.equal(r.sent.length, before + 1, "an unknown isSameDocument is treated as a new document");
});

test("render-process-gone and destroyed each end the epoch; closed ends it, then the registry entry goes", () => {
  const r = rig();
  r.fire("did-navigate");
  r.fire("render-process-gone", {}, { reason: "crashed" });
  assert.deepEqual(r.sent, [[r.id, 1]], "L3");
  assert.equal(r.registry.checkAppSender(r.sender("A")), "stale_document");
  r.contents.mainFrame = { processId: 10, frameToken: "C" };
  r.fire("did-navigate");
  r.fire("destroyed");
  assert.deepEqual(r.sent.at(-1), [r.id, 2], "L3");
  r.closeWindow();
  assert.deepEqual(r.sent.at(-1), [r.id, 3], "L6: closed ends the epoch first");
  assert.equal(r.registry.has(r.id), false);
  r.fire("destroyed");
  assert.equal(r.sent.length, 3, "nothing after the window is gone");
  assert.deepEqual(r.events, ["renderer_gone:1", "destroyed:2", "closed:3"]);
});

test("an abandoned navigation: the still-live document is recorded again at did-stop-loading; a detached frame never is", () => {
  const r = rig();
  r.fire("did-navigate");
  r.fire("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  r.fire("did-stop-loading");
  assert.equal(r.registry.checkAppSender(r.sender("A")), r.id, "L7");
  r.fire("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  r.contents.mainFrame = { processId: 9, frameToken: "A", detached: true };
  r.fire("did-stop-loading");
  r.fire("did-navigate");
  assert.equal(r.registry.documentOf(r.id), undefined, "a detached frame is no document");
  r.contents.mainFrame = { processId: 9, frameToken: "D" };
  r.fire("did-navigate");
  r.contents.mainFrame = { processId: 9, frameToken: "E" };
  r.fire("did-stop-loading");
  assert.equal(r.registry.documentOf(r.id), "9:D", "did-stop-loading never replaces a committed document");
});

test("a throwing gone sender, or a mainFrame that throws, changes nothing", () => {
  const r = rig(() => {
    throw new Error("not running");
  });
  r.fire("did-navigate");
  r.fire("render-process-gone");
  assert.equal(r.registry.epochOf(r.id), 2, "L8");
  Object.defineProperty(r.contents, "mainFrame", { get: () => { throw new Error("destroyed"); } });
  r.fire("did-navigate");
  assert.equal(r.registry.documentOf(r.id), undefined);
});

// OS-3.2 review S2: trust.check's liveness is per lifetime. Mutants: L9 the epoch ignored; L10 a window with no committed document
// live; L11 a window the broker does not know live.
test("liveInEpoch: the identity's window, registered, with a document, in the signed epoch", () => {
  const r = rig();
  const known = (w: string): number | undefined => (w === `w${r.id}` ? r.id : undefined);
  assert.equal(liveInEpoch(r.registry, known, `w${r.id}`, 1), false, "L10: no document yet");
  r.fire("did-navigate");
  assert.equal(liveInEpoch(r.registry, known, `w${r.id}`, 1), true);
  assert.equal(liveInEpoch(r.registry, known, "w99", 1), false, "L11");
  r.fire("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  r.contents.mainFrame = { processId: 9, frameToken: "B" };
  r.fire("did-navigate");
  assert.equal(liveInEpoch(r.registry, known, `w${r.id}`, 1), false, "L9: the ended epoch is not live");
  assert.equal(liveInEpoch(r.registry, known, `w${r.id}`, 2), true);
  assert.equal(liveInEpoch(r.registry, known, `w${r.id}`, undefined), true, "no epoch: the window alone");
  r.closeWindow();
  assert.equal(liveInEpoch(r.registry, known, `w${r.id}`, 2), false);
});

// OS-3.2b: an ended lifetime aborts the window's dialogs BEFORE window.gone. Mutants: L12 a hook not called; L13 the post before
// the aborts; L14 a throwing hook stopping the others or the post.
test("lifetimeEnder: every abort hook, then window.gone; a throwing hook stops nothing", () => {
  const order: string[] = [];
  const end = lifetimeEnder({
    abort: [(id) => void order.push(`native:${id}`), () => { throw new Error("x"); }, (id) => void order.push(`link:${id}`)],
    post: (id, epoch) => void order.push(`gone:${id}:${epoch}`),
  });
  end(3, 7);
  assert.deepEqual(order, ["native:3", "link:3", "gone:3:7"], "L12/L13/L14");
});

test("a reload or a dead renderer reaches the dialogs too, not only the close", () => {
  const aborted: number[] = [];
  const end = lifetimeEnder({ abort: [(id) => void aborted.push(id)], post: () => {} });
  const listeners = new Map<string, Array<(...a: unknown[]) => void>>();
  const contents = { mainFrame: { processId: 1, frameToken: "A" }, on: (e: string, l: (...a: unknown[]) => void) => void listeners.set(e, [...(listeners.get(e) ?? []), l]) };
  const reg = new WindowRegistry();
  const entry = reg.add(42)!;
  trackWindowLifetime({ window: { on: () => {} }, contents: contents as never, registry: reg, id: entry.id, gone: end });
  for (const l of listeners.get("did-navigate") ?? []) l();
  for (const l of listeners.get("did-start-navigation") ?? []) l({ isMainFrame: true, isSameDocument: false });
  for (const l of listeners.get("render-process-gone") ?? []) l();
  assert.deepEqual(aborted, [entry.id, entry.id], "a reload, then a dead renderer");
});

// OS-3.2b review S1. Mutants: L15 the epoch ignored by the dialog's window lookup; L16 an unregistered window resolved.
test("windowInEpoch: the window only while the request's lifetime is the current one", () => {
  const r = rig();
  const known = (w: string): number | undefined => (w === `w${r.id}` ? r.id : undefined);
  assert.equal(windowInEpoch(r.registry, known, `w${r.id}`, 1), r.id);
  r.fire("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  assert.equal(windowInEpoch(r.registry, known, `w${r.id}`, 1), undefined, "L15: the reload ended epoch 1");
  assert.equal(windowInEpoch(r.registry, known, `w${r.id}`, 2), r.id);
  assert.equal(windowInEpoch(r.registry, known, `w${r.id}`, undefined), r.id, "no epoch: the window alone (a run approval)");
  assert.equal(windowInEpoch(r.registry, known, "w99", 1), undefined);
  r.closeWindow();
  assert.equal(windowInEpoch(r.registry, known, `w${r.id}`, 2), undefined, "L16");
});
