// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for the discard's file system (DC-4e, second part): the intake refusals, the owner rule, the last check at
// the rename, the replace outcomes, the observe port and the sweep of crash leftovers
// (packages/daemon-host/src/bindings/discard-fs.ts and discard-fs-observe.ts), and the broker's `beforeRename` hook.
//
//   npm run build && node scripts/mutation/dc-4e-fs.mjs "$PWD"
//
// Each mutant edits ONE compiled file, runs the tests that must catch it, and restores the file (scripts/mutation/run.mjs).
// Not part of the gate.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const H = `${root}/packages/daemon-host/dist`;
const B = `${root}/packages/broker/dist`;
const F = { d: `${H}/src/bindings/discard-fs.js`, o: `${H}/src/bindings/discard-fs-observe.js`, b: `${B}/src/contain-anchored-write.js` };
const T = {
  d: ["discard-fs", "discard-fs-crash"].map((n) => `${H}/test/${n}.test.js`),
  o: ["discard-fs-observe", "discard-fs-crash"].map((n) => `${H}/test/${n}.test.js`),
  b: [`${B}/test/anchored-write.test.js`, `${H}/test/discard-fs.test.js`],
};
const M = [
  // The owner rule.
  ["d", "the setgid directory ignored", "const newGid = (parent.mode & 0o2000) !== 0 ? parent.gid : ids.gid;", "const newGid = ids.gid;"],
  ["d", "the directory's group always taken", "const newGid = (parent.mode & 0o2000) !== 0 ? parent.gid : ids.gid;", "const newGid = parent.gid;"],
  ["d", "another user's file accepted", "return file.uid === ids.uid && file.gid === newGid;", "return file.gid === newGid;"],
  ["d", "another group accepted", "return file.uid === ids.uid && file.gid === newGid;", "return file.uid === ids.uid;"],
  ["d", "an unreported owner accepted", "if (file.uid === undefined || file.gid === undefined || parent.gid === undefined || parent.mode === undefined)", "if (false)"],
  // Intake.
  ["d", "a link in the path followed", 'if (t.realSegments.join("/") !== t.segments.join("/") || t.protected?.gitDir === true)\n            return refuse("symlink");', ""],
  ["d", "a second link accepted", 'if (o.stat.nlink !== 1)\n                return refuse("hard_link");', ""],
  ["d", "an oversize file read", 'if (o.stat.size > max)\n                return refuse("too_large");', ""],
  ["d", "a read-only directory accepted", 'if (!(await writable(parent.fdPath)))\n                    return refuse("not_writable");', ""],
  ["d", "the owner rule skipped at intake", 'if (!ownedAsNew(o.stat, parent.stat, ids()))\n                    return refuse("not_owned");', ""],
  ["d", "one file selected twice accepted", 'if (seen.has(f.id))\n                return refuse("alias");', ""],
  ["d", "another platform served", 'if (!serves())\n            return refuse("unsupported");', ""],
  // The write.
  ["d", "another inode at the rename accepted", "if (replaced.id !== file.id || replaced.nlink !== 1 || !ownedAsNew(replaced, parent, ids()))", "if (replaced.nlink !== 1 || !ownedAsNew(replaced, parent, ids()))"],
  ["d", "the owner rule skipped at the rename", "if (replaced.id !== file.id || replaced.nlink !== 1 || !ownedAsNew(replaced, parent, ids()))", "if (replaced.id !== file.id || replaced.nlink !== 1)"],
  ["d", "a lost change dropped from a write", '{ kind: "written", lostChange: r.lostChange }', '{ kind: "written", lostChange: false }'],
  ["d", "a failed read-back taken as written", 'return back === contentDigest(data) ? { kind: "written"', 'return true ? { kind: "written"'],
  ["d", "a possibly-written write called not placed", 'if (e instanceof BrokerError && e.reason === "possibly-written")', "if (false)"],
  ["b", "the last check never called", "if (o.beforeRename !== undefined)\n                o.beforeRename(cur.stat, await s.dir.stat());", ""],
  // Observation.
  ["o", "a link observed", 'if (t.realSegments.join("/") !== t.segments.join("/"))\n                    return null;', ""],
  ["o", "anything observed", "if (o.stat.kind !== \"file\" || o.stat.size > dfs.max || t.before?.id !== o.stat.id)", "if (o.stat.size > dfs.max)", "equivalent: the broker's anchored open already refuses a non-regular file (fstat before any read) and an inode other than the walk's, so the port's own kind and identity check refuses the same files"],
  ["o", "a growing file observed", "if (bytes.length > dfs.max || bytes.length !== last.size || last.size !== o.stat.size || last.mtime !== o.stat.mtime || last.id !== o.stat.id)", "if (bytes.length > dfs.max)"],
  ["o", "an aborted observation answered", "if (signal.aborted)\n                        return null;\n                    const bytes", "const bytes"],
  // The sweep.
  ["o", "any name swept", "if (TEMP_NAME.test(raw.toString(\"latin1\")))", "if (true)"],
  ["o", "the legacy length missed", "(?:[0-9a-f]{16}|[0-9a-f]{32})", "[0-9a-f]{32}"],
  ["o", "a link, a directory or a second link swept", 'if (st === undefined || st.kind !== "file" || st.nlink !== 1 || st.uid', "if (st === undefined || st.uid"],
  ["o", "another owner's file swept", "|| st.uid !== dfs.ids().uid ||", "||"],
  ["o", "an oversize file swept", "|| st.size > dfs.max)", ")"],
  ["o", "a young file swept", "if (!(ageMs >= SWEEP_GRACE_MS))", "if (false)"],
  ["o", "an endless directory read", "if (++examined > MAX_SWEEP_SCAN)", "if (false)"],
  ["o", "a linked directory swept", 'if (t.realSegments.join("/") !== t.segments.join("/"))\n                    continue;', ""],
];
runMutants({ root, files: F, tests: T, mutants: M, timeoutMs: 900_000 });
