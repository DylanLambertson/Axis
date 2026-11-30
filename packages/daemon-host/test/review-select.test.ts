// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The shared selection resolver (handlers/review-select.ts) answers exactly as `axis.review/1.build` does: one table of
// selections, each sent through the real build call and through `resolveSelection` directly on the same round, with the
// same code and reason (or both accepted). The discard of hunks (DC-4e) calls this one function, so it cannot drift.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DaemonError, type HandlerContext } from "@axis/daemon";
import { reviewBuildReasonSchema } from "@axis/protocol";
import { mapRefusal } from "../src/handlers/review-errors.js";
import { resolveSelection } from "../src/handlers/review-select.js";
import { gitUnavailable, LONG_LINE, reviewRig, sha256, type Client, type ReviewRig } from "./review-rig.js";

const SKIP = gitUnavailable();
const CTX = Array.from({ length: 12 }, (_, i) => `c${i}\n`).join("");
type Outcome = readonly unknown[];

const context = (): HandlerContext => ({ identity: { actor: "user", connectionId: "c".repeat(22), windowId: "w1" }, signal: new AbortController().signal }) as unknown as HandlerContext;

async function viaBuild(c: Client, r: ReviewRig, head: string, selection: unknown[]): Promise<Outcome> {
  const m = await c.call("build", { workspaceId: r.workspaceId, head, selection });
  return m.ok === true ? [true] : [false, m.error?.code, m.error?.details?.["reason"]];
}

async function viaResolver(r: ReviewRig, head: string, selection: unknown[]): Promise<Outcome> {
  try {
    await resolveSelection({ review: r.review, journal: r.journal }, context(), { workspaceId: r.workspaceId, head, selection: selection as never }, (e) => mapRefusal(e, reviewBuildReasonSchema));
    return [true];
  } catch (e) {
    assert.ok(e instanceof DaemonError, String(e));
    return [false, e.code, e.details?.["reason"]];
  }
}

async function setup(t: TestContext): Promise<{ r: ReviewRig; user: Client }> {
  const r = await reviewRig();
  t.after(() => r.cleanup());
  r.write("a.txt", `${CTX}a\n${CTX}b\n`);
  r.write("cut.txt", `${CTX}x\n`);
  r.write("bin.dat", Buffer.from([0, 1, 2]));
  r.git("add", "-A");
  r.git("commit", "-q", "-m", "files");
  r.write("a.txt", `${CTX}A\n${CTX}B\n`);
  r.write("cut.txt", `${CTX}${LONG_LINE}`);
  r.write("bin.dat", Buffer.from([0, 1, 3]));
  r.write("odd�name.txt", "new\n");
  return { r, user: await r.connect() };
}

test("build and the shared resolver give the same answer for every selection of the table", { skip: SKIP ?? false }, async (t) => {
  const { r, user } = await setup(t);
  const view = async (p: string) => {
    const m = await user.call("hunks", { workspaceId: r.workspaceId, fileId: await sha256(p) });
    assert.equal(m.ok, true, JSON.stringify(m.error));
    return m.result as { head: string; fileId: string; versionId: string; hunks?: Array<{ id: string }> };
  };
  const a = await view("a.txt");
  const cut = await view("cut.txt");
  const bin = await view("bin.dat");
  const odd = await view("odd�name.txt");
  const head = a.head;
  const hunk = (v: typeof a, ids: string[], acks?: string[]) => ({ fileId: v.fileId, versionId: v.versionId, hunkIds: ids, ...(acks ? { acknowledgedHunkIds: acks } : {}) });
  const aId = a.hunks?.[0]?.id as string;
  const cutId = cut.hunks?.[0]?.id as string;
  // A well-formed hunk id that is no hunk of this round (the request schema refuses a malformed one before either path).
  const other = aId.slice(0, -1) + (aId.endsWith("0") ? "1" : "0");
  const table: Array<[string, string, unknown[], Outcome]> = [
    ["one hunk", head, [hunk(a, [aId])], [true]],
    ["a cut hunk acknowledged", head, [hunk(cut, [cutId], [cutId])], [true]],
    ["a whole file", head, [{ fileId: a.fileId, versionId: a.versionId, whole: true }], [true]],
    ["HEAD moved", "f".repeat(head.length), [hunk(a, [aId])], [false, "E_CONFLICT", "head_moved"]],
    ["a file not in the round", head, [{ ...hunk(a, [aId]), fileId: "0".repeat(64) }], [false, "E_NOT_FOUND", "file_not_found"]],
    ["another version", head, [{ ...hunk(a, [aId]), versionId: bin.versionId }], [false, "E_CONFLICT", "selection_stale"]],
    ["a hunk not in the round", head, [hunk(a, [other])], [false, "E_CONFLICT", "selection_stale"]],
    ["a cut hunk not acknowledged", head, [hunk(cut, [cutId])], [false, "E_CONFLICT", "truncated_hunk"]],
    ["a file offered whole, by hunk ids", head, [hunk(bin, [other])], [false, "E_INVALID_ARGUMENT", "no_hunks"]],
    ["an unusable path", head, [{ fileId: odd.fileId, versionId: odd.versionId, whole: true }], [false, "E_CONFLICT", "unsafe_path"]],
  ];
  for (const [label, h, selection, expected] of table) {
    const resolved = await viaResolver(r, h, selection);
    const built = await viaBuild(user, r, h, selection);
    assert.deepEqual(resolved, built, `${label}: the resolver answers as build`);
    assert.deepEqual(built, expected, `${label}: build's own answer`);
  }
  // The workspace's own branch not checked out: the last case, as it moves HEAD.
  r.git("checkout", "-q", "--detach");
  const resolved = await viaResolver(r, head, [hunk(a, [aId])]);
  assert.deepEqual(resolved, await viaBuild(user, r, head, [hunk(a, [aId])]));
  assert.deepEqual(resolved, [false, "E_CONFLICT", "not_head"]);
});
