// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The package.json rule (package-json-rules.mjs) on fixtures, and the one React of the lock: a module may name react only
// as a peer at exactly the app's pin; nothing else may name it; the lock holds one react, at that pin.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { manifestProblems, reactEntries } from "./package-json-rules.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (p) => JSON.parse(readFileSync(root + p, "utf8"));
const PIN = read("apps/desktop/package.json").dependencies.react;
const MODULES = new Set(["module-x"]);
const check = (pkg, json) => manifestProblems(pkg, json, PIN, MODULES);

test("the app pins react exactly, and the files module's peer equals that pin (a bump in one fails until the other follows)", () => {
  assert.match(PIN, /^\d+\.\d+\.\d+$/, "an exact version, not a range");
  assert.equal(read("packages/module-files/package.json").peerDependencies.react, PIN);
  assert.deepEqual(manifestProblems("module-files", read("packages/module-files/package.json"), PIN), []);
});

test("a module: react as a peer at the pin only", () => {
  assert.deepEqual(check("module-x", { peerDependencies: { react: PIN } }), []);
  assert.deepEqual(check("module-x", { peerDependencies: { "@axis/shell-sdk": "0.0.0" } }), ["peerDependencies.@axis/shell-sdk: a module's only peer is react"]);
  for (const name of ["react-dom", "preact", "left-pad"]) assert.deepEqual(check("module-x", { peerDependencies: { [name]: PIN } }), [`peerDependencies.${name}: a module's only peer is react`], name);
  for (const v of [`^${PIN}`, `>=${PIN}`, `~${PIN}`, "*", "19", "latest", "19.0.0"]) assert.equal(check("module-x", { peerDependencies: { react: v } }).length, 1, v);
});

test("react as a dependency of any kind fails, for a module and for any other package", () => {
  for (const pkg of ["module-x", "shell-core", "ui"]) {
    for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
      assert.ok(check(pkg, { [field]: { react: PIN } }).some((p) => p.startsWith(`${field}.react`)), `${pkg} ${field}`);
    }
  }
});

test("the peer rule applies only to listed module packages: anything else naming react still fails", () => {
  for (const pkg of ["shell-core", "module-unlisted", "ui"]) assert.deepEqual(check(pkg, { peerDependencies: { react: PIN } }), ["peerDependencies.react"], pkg);
  assert.deepEqual(check("shell-core", { dependencies: { zod: "4.6.6", "@axis/protocol": "0.0.0" } }), []);
  assert.deepEqual(check("shell-core", { dependencies: { "left-pad": "1.0.0" } }), ["dependencies.left-pad"]);
});

test("the lock holds exactly one react, the root's, at the app's pin", () => {
  const lock = read("package-lock.json");
  assert.deepEqual(reactEntries(lock), ["node_modules/react"]);
  assert.equal(lock.packages["node_modules/react"].version, PIN);
  assert.deepEqual(reactEntries({ packages: { "node_modules/react": {}, "packages/module-files/node_modules/react": {} } }).length, 2, "a nested copy is counted");
  assert.deepEqual(reactEntries({ packages: { "node_modules/react-dom": {}, "node_modules/react-is": {} } }), [], "other names are not react");
});

test("no package names a module package as a dependency of any kind, a module included", () => {
  for (const pkg of ["shell-core", "daemon", "module-x"]) {
    for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      assert.ok(check(pkg, { [field]: { "@axis/module-files": "0.0.0" } }).some((p) => p.includes("@axis/module-files")), `${pkg} ${field}`);
    }
  }
  assert.deepEqual(check("shell-core", { dependencies: { "@axis/modules": "0.0.0" } }), [], "only the module-* names");
});
