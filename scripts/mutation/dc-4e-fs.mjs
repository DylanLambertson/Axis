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
const F = { d: `${H}/src/bindings/discard-fs.js`, o: `${H}/src/bindings/discard-fs-observe.js`, b: `${B}/src/contain-anchored-write.js`, f: `${B}/src/fs.js` };
const T = {
  d: ["discard-fs", "discard-fs-crash", "discard-fs-guards"].map((n) => `${H}/test/${n}.test.js`),
  o: ["discard-fs-observe", "discard-fs-crash", "discard-fs-guards"].map((n) => `${H}/test/${n}.test.js`),
  b: [`${B}/test/anchored-write.test.js`, `${H}/test/discard-fs.test.js`, `${H}/test/discard-fs-guards.test.js`],
  // Not the observe tests: their real FIFO has no hang guard, so a blocking open would stall them; the guards test has one.
  f: [`${B}/test/anchored-write.test.js`, `${H}/test/discard-fs-guards.test.js`],
};
const M = [
  ["d", "the setgid directory ignored", "const newGid = (parent.mode & 0o2000) !== 0 ? parent.gid : ids.gid;", "const newGid = ids.gid;"],
  ["d", "the directory's group always taken", "const newGid = (parent.mode & 0o2000) !== 0 ? parent.gid : ids.gid;", "const newGid = parent.gid;"],
  ["d", "another user's file accepted", "return file.uid === ids.uid && file.gid === newGid;", "return file.gid === newGid;"],
  ["d", "another group accepted", "return file.uid === ids.uid && file.gid === newGid;", "return file.uid === ids.uid;"],
  ["d", "an unreported owner accepted", "if (file.uid === undefined || file.gid === undefined || parent.gid === undefined || parent.mode === undefined)", "if (false)"],
  ["d", "the git directory read", "if (t.protected?.gitDir === true)\n            return refuse(\"unsafe_path\");\n        if (t.realSegments.join(\"/\") !== t.segments.join(\"/\"))\n            return refuse(\"symlink\");\n        const size", "if (t.realSegments.join(\"/\") !== t.segments.join(\"/\"))\n            return refuse(\"symlink\");\n        const size", "equivalent at the answer's level only where the reservation accepts: without the size lookup's refusal, the reserve callback runs first and may answer backup_quota or E_UNAVAILABLE; when it accepts, the read refuses the git directory with the same unsafe_path before any byte"],
  ["d", "a link in the path followed", "if (t.realSegments.join(\"/\") !== t.segments.join(\"/\"))\n            return refuse(\"symlink\");\n        const o = await openContained(call.deps, t, \"read\");\n        try {\n            if (o.stat.kind !== \"file\")", "const o = await openContained(call.deps, t, \"read\");\n        try {\n            if (o.stat.kind !== \"file\")"],
  ["d", "a second link accepted", "if (o.stat.nlink !== 1)\n                return refuse(\"hard_link\");", ""],
  ["d", "an oversize file read", "if (o.stat.size > max)\n                return refuse(\"too_large\");", "", "equivalent: the size was reserved from the lookup, and a read whose size differs from it answers changed (a file that grew between the lookup and the read) before this bound is reached"],
  ["d", "a read-only directory accepted", "if (!(await writable(parent.fdPath)))\n                    return refuse(\"not_writable\");", ""],
  ["d", "the owner rule skipped at intake", "if (!ownedAsNew(o.stat, parent.stat, ids()))\n                    return refuse(\"not_owned\");", ""],
  ["d", "a change while it was read accepted", "if (last.id !== o.stat.id || last.size !== o.stat.size || last.mtime !== o.stat.mtime || read.length !== last.size || last.nlink !== 1)\n                return refuse(\"changed\");", ""],
  ["d", "the digest from a second read", "const digest = contentDigest(own);", "const digest = contentDigest(await o.file.read(o.stat.size + 1));"],
  ["d", "a full bound kept for every file", "const own = new Uint8Array(read);", "const own = new Uint8Array(Buffer.concat([read], 1048577).buffer, 0, read.length);"],
  ["d", "one file selected twice accepted", "if (seen.has(f.id))\n                return refuse(\"alias\");", ""],
  ["d", "a cancel between files ignored", "if (call.signal.aborted)\n                return refuse(\"unavailable\");\n            const f = await readOne", "const f = await readOne"],
  ["d", "no identity recheck after intake", "        await call.recheck();\n        return out;", "        return out;"],
  ["d", "no identity recheck before a write", "            await call.recheck();\n            const r = await replaceAnchored", "            const r = await replaceAnchored"],
  ["d", "another platform served", "if (!serves())\n            return refuse(\"unsupported\");", ""],
  ["d", "another inode at the rename accepted", "if (replaced.id !== file.id || replaced.nlink !== 1 || !sameOwner", "if (replaced.nlink !== 1 || !sameOwner"],
  ["d", "the temporary file's owner not compared", "|| replaced.nlink !== 1 || !sameOwner ||", "|| replaced.nlink !== 1 ||"],
  ["d", "the owner rule skipped at the rename", "|| !sameOwner || !ownedAsNew(replaced, parent, ids()))", "|| !sameOwner)"],
  ["d", "a lost change dropped from a write", "{ kind: \"written\", lostChange: r.lostChange }", "{ kind: \"written\", lostChange: false }"],
  ["d", "a failed read-back taken as written", "return back === contentDigest(data) ? { kind: \"written\"", "return true ? { kind: \"written\""],
  ["d", "a possibly-written write called not placed", "if (e instanceof BrokerError && e.reason === \"possibly-written\")", "if (false)"],
  ["d", "a possibly-written write losing its lost change", "lostChange: e.details[\"lostChange\"] === true", "lostChange: false"],
  ["d", "a temporary file left unsaid", "tempLeft: e instanceof BrokerError && e.reason === \"temp-left\"", "tempLeft: false"],
  ["d", "the read-back following a link", "if (t.realSegments.join(\"/\") !== t.segments.join(\"/\"))\n                return undefined;", ""],
  ["b", "the last check never called", "if (o.beforeRename !== undefined)\n                o.beforeRename(cur.stat, await s.dir.stat(), tempStat);", ""],
  ["b", "the last check given the walk's stale stat", "o.beforeRename(cur.stat, await s.dir.stat(), tempStat);", "o.beforeRename(s.before, await s.dir.stat(), tempStat);"],
  ["f", "a FIFO opened blocking", "return constants.O_RDONLY | NOFOLLOW | NONBLOCK;", "return constants.O_RDONLY | NOFOLLOW;"],
  ["f", "the gid reported as the uid", "gid: Number(s.gid) };", "gid: Number(s.uid) };"],
  ["o", "a link observed", "if (!sameSegments(t))\n                    return null;\n                const o", "const o"],
  ["o", "anything observed", "if (o.stat.kind !== \"file\" || o.stat.size > inner.max || t.before?.id !== o.stat.id)", "if (o.stat.size > inner.max)", "equivalent: the broker's anchored open already refuses a non-regular file (fstat before any read) and an inode other than the walk's, so the port's own kind and identity check refuses the same files"],
  ["o", "an oversize file read before refused", "|| o.stat.size > inner.max ||", "||"],
  ["o", "a growing file observed", "if (bytes.length !== last.size || last.size !== o.stat.size || last.mtime !== o.stat.mtime || last.id !== o.stat.id)", "if (bytes.length !== last.size)"],
  ["o", "a same-size rewrite observed", "|| last.mtime !== o.stat.mtime ||", "||"],
  ["o", "an aborted observation answered", "if (signal.aborted)\n                        return null;\n                    const bytes", "const bytes"],
  ["o", "any name swept", "if (TEMP_NAME.test(raw.toString(\"latin1\")))", "if (true)"],
  ["o", "a prefixed name swept", "export const TEMP_NAME = /^\\.axis-swap-", "export const TEMP_NAME = /\\.axis-swap-"],
  ["o", "the legacy length missed", "(?:[0-9a-f]{16}|[0-9a-f]{32})", "[0-9a-f]{32}"],
  ["o", "a link, a directory or a second link swept", "if (st === undefined || st.kind !== \"file\" || st.nlink !== 1 || st.uid", "if (st === undefined || st.uid"],
  ["o", "another owner's file swept", "|| st.uid !== inner.ids().uid ||", "||"],
  ["o", "an oversize file swept", "|| st.size > inner.max)", ")"],
  ["o", "a young file swept", "if (!(ageMs >= graceMs))", "if (false)"],
  ["o", "an endless directory read", "if (++examined > MAX_SWEEP_SCAN)", "if (false)"],
  ["o", "a linked directory swept", "if (!sameSegments(t))\n                    continue;", ""],
  ["o", "more than 200 parents visited", ".slice(0, MAX_SWEEP_PARENTS)", ""],
  ["o", "another mount swept", "|| (await inner.mountId(fd)) !== rootMount)", ")"],
  ["o", "a cancelled sweep going on", "if (signal.aborted)\n                break;", "", "equivalent: the check before each entry stops a cancelled sweep in the next directory before it removes anything"],
  ["d", "a forged file replaced", "open && produced.has(file) ? track(replace(call, file, data))", "open ? track(replace(call, file, data))"],
  ["d", "the calls still running not awaited", "while (running.size > 0)\n                        await Promise.allSettled([...running]);", ""],
  ["d", "a constant mount id", "export const readMountId = (fd) => readFile(`/proc/self/fdinfo/${fd}`, \"utf8\").then(parseMountId, () => undefined);", "export const readMountId = (fd) => Promise.resolve(\"1\");"],
  ["d", "a mount id read leniently", "return /^mnt_id:\\s*(\\d+)$/m.exec(text)?.[1];", "return /mnt_id:\\s*(\\S+)/m.exec(text)?.[1];"],
  ["o", "another device swept", "|| devOf(open.stat.id) !== rootDev ||", "||"],
  ["o", "an unreadable root mount id read as any", "|| rootMount === undefined)", ")"],
  ["d", "an intake after the callback returned", "intake: (paths, reserve) => open\n", "intake: (paths, reserve) => true\n"],
  ["d", "no reservation before the reads", "reserve?.(sizes.reduce((n, s) => n + s, 0));", ""],
  ["d", "a size changed since the lookup accepted", "if (o.stat.size !== planned)\n                return refuse(\"changed\");", ""],
  ["d", "the bytes lent by reference", "return own.slice();", "return own;"],
  ["o", "a cancel checked per directory only", "if (signal.aborted)\n                            break; // checked per entry: a sweep cut off stops at the next one", ""],
  ["o", "a failed removal not counted as left", "() => void left++);", "() => undefined);"],
  ["o", "what is left never reported", "report?.(left);", "void 0;"],
  ["d", "a file grown past the bound answered as too large", "if (o.stat.size !== planned)\n                return refuse(\"changed\");", ""],
];
runMutants({ root, files: F, tests: T, mutants: M, timeoutMs: 900_000 });
