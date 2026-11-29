// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The files handlers over real repositories: a service with a settlement probe, the three handlers, and an outcome helper
// that also asserts every error text is fixed.
import assert from "node:assert/strict";
import { DaemonError, type HandlerContext } from "@axis/daemon";
import { FilesCallLimit, type Admission } from "../src/bindings/files-admission.js";
import { createFilesService, type FilesBindingDeps } from "../src/bindings/files.js";
import { createFilesHandlers, type FilesRevealEvent } from "../src/handlers/files.js";
import { world } from "./files-admission-rig.js";

export function rig(over: Partial<FilesBindingDeps> = {}) {
  const w = world();
  const limit = new FilesCallLimit();
  const settled: Array<Promise<void>> = [];
  const calls: Admission[] = [];
  const reveals: FilesRevealEvent[] = [];
  let auditFails = false;
  const files = createFilesService({
    journal: w.journal, limit, platform: "linux", uid: process.getuid?.(),
    onSettle: (p, adm) => (settled.push(p), calls.push(adm)),
    ...over,
  });
  const h = createFilesHandlers({ files, audit: { append: (e) => { if (auditFails) throw new Error("disk full"); reveals.push(e); } } });
  const ctx = (actor = "user", signal: globalThis.AbortSignal = new AbortController().signal, clientKind: "desktop" | "web" | "plugin" = "desktop"): HandlerContext =>
    ({ identity: { connectionId: "c1", windowId: "w1", actorId: actor, actor, trusted: true, clientKind }, requestId: "r", correlationId: "r", signal }) as unknown as HandlerContext;
  const call = (m: "list" | "stat" | "read", payload: unknown, c = ctx()): Promise<unknown> => (h[m] as (c: HandlerContext, p: never) => Promise<unknown>)(c, payload as never);
  const outcome = async (m: "list" | "stat" | "read", payload: unknown, c = ctx()): Promise<string> => {
    try {
      await call(m, payload, c);
      return "ok";
    } catch (e) {
      assert.ok(e instanceof DaemonError, String(e));
      const reason = (e.details as { reason?: string } | undefined)?.reason;
      assert.ok(!/\/|REPO|secret/i.test(e.message), `fixed text: ${e.message}`);
      return reason === undefined ? e.code : `${e.code}:${reason}`;
    }
  };
  const drained = async (): Promise<void> => {
    await Promise.all(settled);
    assert.equal(limit.active, 0, "every slot released");
    for (const a of calls) {
      assert.ok(a.peak <= 8, `peak ${a.peak}`);
      assert.equal(a.open, 0);
      assert.ok([...a.closes.values()].every((n) => n === 1), "each descriptor closed exactly once");
    }
  };
  return { ...w, limit, calls, reveals, ctx, call, outcome, drained, failAudit: () => void (auditFails = true) };
}
