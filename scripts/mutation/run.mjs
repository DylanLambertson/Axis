// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// The mutation runner shared by scripts/mutation/*.mjs (N1f review 1 nit 3). A mutant is
// [fileKey, name, from, to] or [fileKey, name, from, to, equivalentReason]; `from` and `to` may be arrays of equal
// length, for one mutant made of several edits in the same file:
//
// - it replaces the ONE occurrence of `from` with `to` in the compiled file, runs the tests listed for that file, and
//   restores the file;
// - a plain mutant must be KILLED (the tests fail); one that survives fails the run;
// - an EQUIVALENT mutant (a fifth field, the reason it cannot change behaviour) is RUN too and must SURVIVE: if a test
//   kills it, it was not equivalent, and the run fails and asks for it to be reclassified;
// - an anchor found 0 or 2+ times is STALE and fails the run, so the list keeps up with the code;
// - a mutant that does not parse (`node --check`) is an ERROR, never a kill: a file that fails to load fails its tests
//   whatever the mutant meant;
// - a missing test file, a spawn error, a timeout or a signal is an ERROR, never counted as "killed". The tests run with
//   --test-force-exit, so a mutant that fails its tests but leaves a handle open (a hung socket) still ends and counts as
//   killed by its failing tests, not by the clock.
// - before any mutant, each distinct test list runs once on the unmutated files and must pass: a list that fails on its own
//   (a missing export condition, a broken import) is an ERROR, never a kill. `nodeArgs` go before `--test` (e.g.
//   `--conditions=test` for a test that reaches a test-only export).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

/** The mutants of one shard (`--shard i/n` in `args`: every n-th mutant from the i-th, so each shard takes a part of every
 * group of the list), or all of them without the option. Anything else after the root, or a shard outside 1..n, throws: a
 * mistyped option must not run a different set and look like a full one. */
export function shardOf(mutants, args) {
  if (args.length === 0) return mutants;
  const m = args.length === 2 && args[0] === "--shard" ? /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(args[1]) : null;
  if (m === null || Number(m[1]) > Number(m[2])) throw new Error(`expected no option or --shard i/n with 1 <= i <= n, got: ${args.join(" ")}`);
  const [i, n] = [Number(m[1]), Number(m[2])];
  return mutants.filter((_, k) => k % n === i - 1);
}

/** Runs `mutants` and exits 0 only when every plain mutant is killed and every equivalent survives. */
export function runMutants({ root, files, tests, mutants, timeoutMs = 300_000, nodeArgs = [] }) {
  for (const [k, list] of Object.entries(tests)) {
    for (const t of list) {
      const path = t.startsWith("/") ? t : `${root}/${t}`;
      if (!existsSync(path)) {
        console.log(`ERROR   test file for ${k} is missing: ${t}`);
        process.exit(2);
      }
    }
  }
  const runTests = (list) => spawnSync(process.execPath, [...nodeArgs, "--test", "--test-force-exit", "--test-timeout=60000", ...list], { cwd: root, encoding: "utf8", timeout: timeoutMs, maxBuffer: 1 << 28 });
  for (const list of new Set(Object.values(tests).map((l) => JSON.stringify(l)))) {
    const r = runTests(JSON.parse(list));
    if (r.status !== 0) {
      console.log(`ERROR   the unmutated tests fail: ${list}`);
      process.exit(2);
    }
  }
  const orig = Object.fromEntries(Object.entries(files).map(([k, f]) => [k, readFileSync(f, "utf8")]));
  const tally = { killed: 0, equivalent: 0, survived: 0, stale: 0, error: 0, misclassified: 0 };
  try {
    for (const [f, name, from, to, equivalent] of mutants) {
      // One edit, or several in the same file (`from` and `to` as arrays of equal length, each anchor found once).
      const froms = Array.isArray(from) ? from : [from];
      const tos = Array.isArray(to) ? to : [to];
      const counts = froms.map((a) => orig[f].split(a).length - 1);
      if (froms.length !== tos.length || counts.some((n) => n !== 1)) {
        console.log(`STALE(${counts.join(",")}) ${name} [${f}: ${files[f]}]`);
        tally.stale++;
        continue;
      }
      writeFileSync(files[f], froms.reduce((text, a, i) => text.replace(a, tos[i]), orig[f]));
      // A mutant that does not parse would fail every test by failing to load, and look killed: it is an ERROR. Only JavaScript is
      // checked (`node --check` cannot parse another language; a mutated C text, for one, is read as text by its tests).
      const parses = /\.(c|m)?js$/.test(files[f]) ? spawnSync(process.execPath, ["--check", files[f]], { encoding: "utf8" }) : { status: 0 };
      if (parses.status !== 0) {
        writeFileSync(files[f], orig[f]);
        console.log(`ERROR   ${name} (the mutant does not parse)`);
        tally.error++;
        continue;
      }
      const r = runTests(tests[f]);
      writeFileSync(files[f], orig[f]);
      if (r.error !== undefined || r.signal !== null || r.status === null) {
        console.log(`ERROR   ${name} (${r.error?.code ?? r.signal ?? "no exit status"})`);
        tally.error++;
        continue;
      }
      const killed = r.status !== 0;
      if (equivalent !== undefined) {
        if (killed) {
          console.log(`MISCLASSIFIED ${name}: marked equivalent (${equivalent}) but a test kills it`);
          tally.misclassified++;
        } else {
          console.log(`equivalent ${name}`);
          tally.equivalent++;
        }
      } else if (killed) {
        // Which test failed, so a kill by a flaky timing is visible as one.
        const by = /^\s*✖ (.+?)(?: \(\d[\d.]*m?s\))?$/m.exec(r.stdout ?? "")?.[1];
        console.log(`killed  ${name}${by === undefined ? "" : `  [by: ${by}]`}`);
        tally.killed++;
      } else {
        console.log(`SURVIVED ${name}`);
        tally.survived++;
      }
    }
  } finally {
    for (const k of Object.keys(files)) writeFileSync(files[k], orig[k]);
  }
  console.log(`${mutants.length} mutants: ${tally.killed} killed, ${tally.equivalent} equivalent (ran, survived as expected), ${tally.survived} survived, ${tally.stale} stale, ${tally.error} errors, ${tally.misclassified} misclassified`);
  process.exit(tally.survived + tally.stale + tally.error + tally.misclassified === 0 ? 0 : 1);
}
