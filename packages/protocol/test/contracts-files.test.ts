// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// axis.files/1 (DC-1a PR 3, docs/design/files-contract.md sections 3.1, 3.7, 4 and 5): strict, closed, bounded, planned.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FILES_REASONS,
  filesReasonSchema,
  lookupMethod,
  lookupMethodIn,
  plannedContracts,
  MAX_FILES_CURSOR,
  MAX_FILES_DISPLAY_NAME,
  MAX_FILES_RULE_LABEL,
  inspectMessage,
  MAX_FILES_PAGE,
  MAX_FILES_TEXT_BYTES,
} from "../src/index.js";
import type { Sample } from "./suite.js";
import { accepts, rejects, runSuite, schemaOf } from "./suite.js";

const T = { workspaceId: "ws-1" };
/** The worst-case list reply measured by the message walk (bytes), pinned; the contract states it (section 4). */
const WORST_LIST_BYTES = 978_558;
const V = "a".repeat(64);
const D = `sha256:${"b".repeat(64)}`;
const CUR = `f1.${"c".repeat(32)}.${"d".repeat(16)}.${"e".repeat(20)}`;
const entry = (over: Record<string, unknown> = {}) => ({
  name: "a.txt", displayName: "a.txt", addressable: true, kind: "file", size: 3, executable: false, sensitive: false, protectedPath: false, protectedRules: [], ...over,
});
const textRead = (text: string, over: Record<string, unknown> = {}) =>
  Object.fromEntries(
    Object.entries({ kind: "text", text, size: new TextEncoder().encode(text).length, complete: true, suspicious: false, version: V, contentDigest: D, ...over }).filter(([, v]) => v !== undefined),
  );

const SAMPLES: readonly Sample[] = [
  { contract: "axis.files", method: "list", side: "request", name: "the root of a workspace", value: { target: T, path: "" } },
  { contract: "axis.files", method: "list", side: "request", name: "a checkout directory, next page", value: { target: { projectId: "p-1" }, path: "src", cursor: CUR } },
  {
    contract: "axis.files", method: "list", side: "response", name: "every kind",
    value: {
      entries: [
        entry(),
        entry({ name: null, displayName: "bad\\u{1b}name", addressable: false }),
        entry({ name: "d", displayName: "d", kind: "dir", size: undefined, executable: undefined }),
        { name: "l", displayName: "l", addressable: true, kind: "symlink", escapes: true, sensitive: false, protectedPath: false, protectedRules: [] },
        entry({ name: ".env", displayName: ".env", sensitive: true }),
        entry({ name: "ci.yml", displayName: "ci.yml", protectedPath: true, protectedRules: ["ci-workflow"] }),
      ].map((e) => Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined))),
      nextCursor: CUR,
    },
  },
  { contract: "axis.files", method: "stat", side: "request", name: "a file", value: { target: T, path: "src/a.txt" } },
  { contract: "axis.files", method: "stat", side: "response", name: "a symlink", value: { kind: "symlink", size: 0, executable: false, version: V, sensitive: false, protectedPath: false, protectedRules: [], targetInside: true } },
  { contract: "axis.files", method: "read", side: "request", name: "a reveal", value: { target: T, path: ".env", reveal: true } },
  { contract: "axis.files", method: "read", side: "response", name: "complete text", value: textRead("hello\r\n") },
  { contract: "axis.files", method: "read", side: "response", name: "cut text", value: { kind: "text", text: "he", size: 10, complete: false, suspicious: true, version: V } },
  { contract: "axis.files", method: "read", side: "response", name: "binary", value: { kind: "binary", size: 9, version: V } },
];
runSuite(SAMPLES);

const req = (m: "list" | "stat" | "read") => schemaOf("axis.files", m, "request");
const res = (m: "list" | "stat" | "read") => schemaOf("axis.files", m, "response");

test("axis.files/1 is served (DC-1a PR 5b) and no longer planned, with its tiers, reads and no replay", () => {
  for (const [m, tier] of [["list", 0], ["stat", 0], ["read", 1]] as const) {
    const spec = lookupMethod("axis.files", 1, m);
    assert.equal(spec?.tier, tier, m);
    assert.equal(spec?.sideEffect, "read", m);
    assert.equal(spec?.idempotency, "none", m);
    assert.equal(lookupMethodIn(plannedContracts, "axis.files", 1, m), undefined, `${m} is not planned too`);
  }
});

test("the target is exactly one of a workspace and a project", () => {
  rejects(req("stat"), { target: { workspaceId: "w", projectId: "p" }, path: "a" }, "both");
  rejects(req("stat"), { target: {}, path: "a" }, "neither");
  rejects(req("stat"), { target: { workspaceId: "w", root: "/etc" }, path: "a" }, "an extra key (a root from the request)");
  rejects(req("stat"), { target: T, path: "a", root: "/etc" }, "an extra top-level key");
});

test("request paths: the repository-relative rules, 4,096 bytes, 256 segments, 255-byte segments, no lone surrogate", () => {
  for (const bad of ["/etc/passwd", "C:/x", "a/../b", "a/./b", "a//b", ".git/config", "a/.GIT/x", "a\\b", "-rf", ":(top)x", "a\u0000b", "a\u202eb", "a\u200bb", "a\ud800b", ""]) {
    rejects(req("stat"), { target: T, path: bad }, JSON.stringify(bad));
  }
  accepts(req("list"), { target: T, path: "" }, "list takes the root");
  rejects(req("read"), { target: T, path: "." }, "no other spelling of the root");
  const seg255 = "\u00e9".repeat(127) + "x"; // 255 UTF-8 bytes
  accepts(req("stat"), { target: T, path: seg255 }, "a 255-byte segment");
  rejects(req("stat"), { target: T, path: `${seg255}x` }, "a 256-byte segment");
  accepts(req("stat"), { target: T, path: Array.from({ length: 256 }, () => "a").join("/") }, "256 segments");
  rejects(req("stat"), { target: T, path: Array.from({ length: 257 }, () => "a").join("/") }, "257 segments");
  const path = (last: number) => [...Array.from({ length: 16 }, () => "a".repeat(240)), "a".repeat(last)].join("/"); // 17 x 240 + 16 = 4,096
  accepts(req("stat"), { target: T, path: path(240) }, "4,096 bytes");
  rejects(req("stat"), { target: T, path: path(241) }, "4,097 bytes");
  // The bound is in bytes, not characters: 17 segments of 120 two-byte characters are 4,096 bytes and 2,056 characters.
  const wide = (extra: string) => [...Array.from({ length: 16 }, () => "\u00e9".repeat(120)), "\u00e9".repeat(120) + extra].join("/");
  accepts(req("stat"), { target: T, path: wide("") }, "4,096 bytes of two-byte characters");
  rejects(req("stat"), { target: T, path: wide("\u00e9") }, "4,098 bytes in only 2,057 characters");
  rejects(req("stat"), { target: T, path: wide("x") }, "exactly 4,097 bytes in 2,057 characters");
});

test("reveal is only true", () => {
  rejects(req("read"), { target: T, path: ".env", reveal: false }, "false");
  rejects(req("read"), { target: T, path: ".env", reveal: "yes" }, "a string");
});

test("the cursor: the strict shape, up to 1,419 characters", () => {
  const max = `f1.${"c".repeat(32)}.${"d".repeat(16)}.${"A".repeat(1366)}`;
  assert.equal(max.length, MAX_FILES_CURSOR);
  accepts(req("list"), { target: T, path: "", cursor: max }, "the maximum cursor");
  rejects(req("list"), { target: T, path: "", cursor: `${max}A` }, "one character more");
  for (const bad of ["f2.x", `f1.${"c".repeat(31)}.${"d".repeat(16)}.`, `f1.${"c".repeat(32)}.${"d".repeat(16)}.a+b`, `f1.${"C".repeat(32)}.${"d".repeat(16)}.`]) {
    rejects(req("list"), { target: T, path: "", cursor: bad }, bad);
  }
});

test("entries: names the client can send back, consistent flags, at most 500", () => {
  rejects(res("list"), { entries: [entry({ addressable: false })] }, "a name but not addressable");
  rejects(res("list"), { entries: [entry({ name: null, addressable: true })] }, "addressable without a name");
  rejects(res("list"), { entries: [entry({ name: "a/b" })] }, "a name of two segments");
  rejects(res("list"), { entries: [entry({ name: "x\u001b" })] }, "a raw control in a name");
  // Section 3.1: the no ':' or '-' rule is for the START of a path, so such a name inside a directory is a valid entry name.
  accepts(res("list"), { entries: [entry({ name: "-dash", displayName: "-dash" })] }, "a name starting with -");
  accepts(res("list"), { entries: [entry({ name: ":colon", displayName: ":colon" })] }, "a name starting with :");
  rejects(res("list"), { entries: [entry({ name: "", displayName: "x" })] }, "an empty name");
  rejects(res("list"), { entries: [entry({ name: "..", displayName: ".." })] }, "a dot-dot name");
  rejects(res("list"), { entries: [entry({ name: ".GIT", displayName: ".GIT" })] }, "a git directory name in any spelling");
  rejects(res("list"), { entries: [entry({ name: "a\u202eb" })] }, "a raw bidi control in a name");
  rejects(res("list"), { entries: [entry({ displayName: "x\u202e" })] }, "a raw bidi control in a display name");
  rejects(res("list"), { entries: [entry({ kind: "dir" })] }, "a size on a directory");
  const link = { name: "l", displayName: "l", addressable: true, kind: "symlink", sensitive: false, protectedPath: false, protectedRules: [] };
  accepts(res("list"), { entries: [{ ...link, escapes: false }] }, "a symlink with escapes (the control)");
  rejects(res("list"), { entries: [link] }, "a symlink without escapes");
  rejects(res("list"), { entries: [entry({ escapes: false })] }, "escapes on a file");
  rejects(res("list"), { entries: [entry({ protectedPath: true })] }, "protected without rules");
  const many = Array.from({ length: MAX_FILES_PAGE }, (_, i) => entry({ name: `f${i}`, displayName: `f${i}` }));
  accepts(res("list"), { entries: many }, "500 entries");
  rejects(res("list"), { entries: [...many, entry()] }, "501 entries");
});

test("a worst-case 500-entry list fits the message walk with a pinned margin", () => {
  // Every field at its bound: a 255-byte name, a 255-unit display name of three-byte characters, four 64-unit three-byte
  // rule labels, the largest size, and a maximum cursor.
  const wideName = (i: number) => `${String(i).padStart(3, "0")}${"a".repeat(252)}`;
  const label = "\u4e2d".repeat(MAX_FILES_RULE_LABEL);
  const entries = Array.from({ length: MAX_FILES_PAGE }, (_, i) => ({
    name: wideName(i), displayName: "\u4e2d".repeat(MAX_FILES_DISPLAY_NAME), addressable: true, kind: "file", size: Number.MAX_SAFE_INTEGER,
    executable: true, sensitive: true, protectedPath: true, protectedRules: [label, label, label, label],
  }));
  const reply = { entries, nextCursor: `f1.${"c".repeat(32)}.${"d".repeat(16)}.${"A".repeat(1366)}` };
  accepts(res("list"), reply, "the worst case");
  const envelope = { v: 1, id: "q".repeat(64), ok: true, result: reply };
  // The smallest byte budget that still admits it: the margin under the 1 MiB message is pinned.
  let lo = 0;
  let hi = 1_048_576;
  assert.equal(inspectMessage(envelope).ok, true);
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (inspectMessage(envelope, { maxBytes: mid }).ok) hi = mid;
    else lo = mid + 1;
  }
  assert.ok(lo <= WORST_LIST_BYTES, `the worst case needs ${lo} bytes, over the pinned ${WORST_LIST_BYTES}`);
  assert.ok(1_048_576 - lo >= 60_000, `margin ${1_048_576 - lo} bytes`);
});

test("stat: no times, no inode, no target path; targetInside exactly for a symlink", () => {
  rejects(res("stat"), { kind: "file", size: 1, executable: false, version: V, sensitive: false, protectedPath: false, protectedRules: [], targetInside: true }, "targetInside on a file");
  rejects(res("stat"), { kind: "file", size: 1, executable: false, version: V, sensitive: false, protectedPath: false, protectedRules: [], mtime: 1 }, "a time");
  rejects(res("stat"), { kind: "symlink", size: 1, executable: false, version: V, sensitive: false, protectedPath: false, protectedRules: [], target: "/etc" }, "a target path");
});

test("read: text up to the 262,144-byte string ceiling, a digest exactly for a complete read", () => {
  accepts(res("read"), textRead("x".repeat(MAX_FILES_TEXT_BYTES)), "262,144 bytes");
  rejects(res("read"), textRead("x".repeat(MAX_FILES_TEXT_BYTES + 1)), "262,145 bytes");
  accepts(res("read"), textRead("\u4e2d".repeat(87_381), { complete: false, contentDigest: undefined, size: 900_000 }), "262,143 bytes of three-byte text, cut");
  rejects(res("read"), textRead("abc", { contentDigest: undefined }), "complete without a digest");
  rejects(res("read"), textRead("abc", { complete: false }), "a digest on a cut read");
  rejects(res("read"), textRead("abc", { size: 4 }), "a complete read whose size differs from its bytes");
  rejects(res("read"), { kind: "binary", size: 1, version: V, text: "x" }, "bytes on a binary reply");
});

test("the refusal reasons are a closed set", () => {
  for (const r of ["not_found", "git_dir", "symlink_escape", "sensitive", "changed", "invalid_path", "not_regular", "not_a_directory", "too_large", "bad_cursor", "name_too_long"]) {
    assert.equal(filesReasonSchema.safeParse(r).success, true, r);
  }
  assert.equal(filesReasonSchema.safeParse("policy_denied").success, false);
  assert.equal(new Set(FILES_REASONS).size, FILES_REASONS.length);
});
