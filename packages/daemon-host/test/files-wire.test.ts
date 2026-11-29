// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a (docs/design/files-contract.md sections 3.4 to 3.7 and 5): the pure parts of the files binding.
import { test } from "node:test";
import assert from "node:assert/strict";
import { BrokerError, type Reason } from "../src/bindings/files-wire.js";
import { FILES_REFUSALS, MAX_FILES_KEY_BYTES } from "@axis/protocol";
import { AdmissionRefusal } from "../src/bindings/files-admission.js";
import { cursorBinding, cursorIncarnation, decodeCursor, decodeText, encodeCursor, isSuspicious, matchSensitive, toFilesRefusal, wireOfReason } from "../src/bindings/files-wire.js";

test("the broker-to-wire mapper follows the contract's table and only ever yields a closed code and reason", () => {
  const table: Array<[Reason, string]> = [
    ["not-found", "E_NOT_FOUND:not_found"], ["unregistered", "E_NOT_FOUND:not_found"], ["root-moved", "E_NOT_FOUND:not_found"], ["root-in-repository", "E_NOT_FOUND:not_found"],
    ["symlink-escape", "E_CONFLICT:symlink_escape"], ["symlink-dangling", "E_CONFLICT:symlink_escape"], ["outside-root", "E_CONFLICT:symlink_escape"],
    ["swapped", "E_CONFLICT:changed"], ["stale", "E_CONFLICT:changed"], ["path-changed", "E_CONFLICT:changed"],
    ["not-regular", "E_INVALID_ARGUMENT:not_regular"],
    ["invalid-path", "E_INVALID_ARGUMENT:invalid_path"], ["dotdot", "E_INVALID_ARGUMENT:invalid_path"], ["backslash", "E_INVALID_ARGUMENT:invalid_path"], ["drive-prefix", "E_INVALID_ARGUMENT:invalid_path"],
    ["unc-or-device", "E_INVALID_ARGUMENT:invalid_path"], ["win-name", "E_INVALID_ARGUMENT:invalid_path"], ["invalid-call", "E_INVALID_ARGUMENT:invalid_path"],
    ["aborted", "E_CANCELLED:-"], ["anchor-closed", "E_UNAVAILABLE:-"], ["anchor-unavailable", "E_UNAVAILABLE:-"], ["anchor-unsupported", "E_UNAVAILABLE:-"],
    ["fs-error", "E_UNAVAILABLE:-"], ["hardlink", "E_UNAVAILABLE:-"], ["exists", "E_UNAVAILABLE:-"], ["too-large", "E_UNAVAILABLE:-"], ["protected-path", "E_UNAVAILABLE:-"], ["approval-declined", "E_UNAVAILABLE:-"],
  ];
  for (const [reason, wire] of table) {
    const r = wireOfReason(reason);
    assert.equal(`${r.code}:${r.reason ?? "-"}`, wire, reason);
    const via = toFilesRefusal(new BrokerError("E_POLICY_DENIED", reason, "/home/secret/path"));
    assert.equal(`${via.code}:${via.reason ?? "-"}`, wire);
    assert.ok(!via.message.includes("/home"), "no broker text crosses");
    if (r.reason !== undefined) assert.ok((FILES_REFUSALS as Record<string, readonly string[]>)[r.code]?.includes(r.reason));
  }
  assert.equal(toFilesRefusal(new AdmissionRefusal("E_NOT_FOUND", "not_found")).reason, "not_found");
  assert.equal(toFilesRefusal(new AdmissionRefusal("E_UNAVAILABLE", "anchor_closed")).code, "E_UNAVAILABLE", "anchor-closed at any point is unavailable");
  assert.equal(toFilesRefusal(Object.assign(new Error("EIO /home/x"), { code: "EIO" })).code, "E_UNAVAILABLE");
});

test("the sensitive matcher labels each rule over folded names, at any depth, and under the secret-store directories", () => {
  const cases: Array<[string, string | undefined]> = [
    [".env", "env-file"], ["app/.ENV", "env-file"], [".env.local", "env-file"], [".envrc", "env-file"], ["env", undefined],
    ["tls/server.pem", "private-key"], ["x.KEY", "private-key"], ["id_ed25519.pub", "private-key"], ["a.p12", "private-key"], ["k.jks", "private-key"],
    [".aws/credentials", "credentials-file"], ["home/.netrc", "credentials-file"], [".npmrc", "credentials-file"], [".git-credentials", "credentials-file"],
    ["config/secrets.yml", "secrets-file"], ["prod.tfvars", "secrets-file"], ["terraform.tfstate", "secrets-file"],
    ["vault.kdbx", "password-store"],
    [".kube/config", "secret-store-dir"], [".docker/config.json", "secret-store-dir"], [".ssh/known_hosts", "secret-store-dir"], [".gnupg/x", "secret-store-dir"],
    ["src/index.ts", undefined], [".ssh", undefined], ["README.md", undefined],
  ];
  for (const [p, label] of cases) assert.equal(matchSensitive(p.split("/")), label, p);
});

test("cursors round-trip, and decoding refuses every non-canonical or oversized form", () => {
  const b = cursorBinding("project", "p", "src");
  assert.match(b, /^[0-9a-f]{32}$/);
  assert.notEqual(b, cursorBinding("workspace", "p", "src"), "the target kind is bound");
  assert.notEqual(b, cursorBinding("project", "p", "src2"), "the path is bound");
  const inc = cursorIncarnation("1:2");
  assert.match(inc, /^[0-9a-f]{16}$/);
  const key = Buffer.from([0xff, 0x00, 0x61, 0xfe]);
  const c = encodeCursor(b, inc, key);
  assert.deepEqual(decodeCursor(c), { binding: b, incarnation: inc, key });
  assert.equal(decodeCursor(`${c}x`), undefined, "a length of 1 mod 4");
  assert.equal(decodeCursor(`f1.${b}.${inc}.AB`), undefined, "nonzero trailing bits");
  assert.equal(decodeCursor(`f1.${b}.${inc}.AA`)?.key.length, 1, "canonical");
  assert.equal(decodeCursor(encodeCursor(b, inc, Buffer.alloc(MAX_FILES_KEY_BYTES + 1))), undefined, "a key over 1,024 bytes");
  assert.ok(decodeCursor(encodeCursor(b, inc, Buffer.alloc(MAX_FILES_KEY_BYTES, 0x61))) !== undefined);
  assert.equal(decodeCursor(`f2.${b}.${inc}.AA`), undefined, "the shape");
});

test("decoding is fatal UTF-8: NUL or malformed is binary, a cut drops only an unfinished tail, the true end does not", () => {
  const enc = (s: string): Buffer => Buffer.from(s, "utf8");
  assert.equal(decodeText(enc("a\0b"), false), undefined);
  assert.equal(decodeText(Buffer.from([0x61, 0xc3, 0x28]), false), undefined, "malformed in the middle");
  const euro = enc("ab€");
  assert.equal(decodeText(euro.subarray(0, 4), true), "ab", "a cut inside the last sequence drops only that tail");
  assert.equal(decodeText(euro.subarray(0, 4), false), undefined, "at the true end an unfinished sequence is malformed");
  assert.equal(decodeText(Buffer.from([0x61, 0xc3, 0x28, 0x62, 0xe2]), true), undefined, "malformed bytes before the tail are still refused");
  assert.equal(decodeText(enc("﻿x\r\n"), false), "﻿x\r\n", "BOM and CRLF kept");
});

test("suspicious: format and control characters, but not tab, LF, CR or one leading BOM", () => {
  assert.equal(isSuspicious("a\tb\r\nc\n"), false);
  assert.equal(isSuspicious("﻿hello"), false);
  assert.equal(isSuspicious("a﻿b"), true, "a BOM elsewhere");
  assert.equal(isSuspicious("﻿﻿x"), true, "a second BOM");
  assert.equal(isSuspicious("x‍y"), true, "a zero-width joiner");
  assert.equal(isSuspicious("abc‮"), true, "a bidi control");
  assert.equal(isSuspicious("é"), false, "an ordinary combining mark");
  assert.equal(isSuspicious("a\u001bb"), true, "ESC");
});
