// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for the backup store's responsiveness test (DC-4b, docs/design/discard-hunks.md section 9.3): a store that
// does its I/O on the event loop must fail every attempt of the lag test in test/backup-store-crash.test.ts.
//
//   npm run build && node scripts/mutation/backup-store-lag.mjs "$PWD"
//
// The mutant writes and syncs each blob synchronously at the call, before the store's own asynchronous write: a 16 MiB,
// 200-file backup started with Promise.all then blocks the loop for about a second (measured on WSL2, 14 cores). Each
// mutant edits ONE compiled file and restores it (scripts/mutation/run.mjs). Not part of the gate.
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const D = `${root}/packages/daemon-host/dist`;
const F = { s: `${D}/src/bindings/backup-store.js` };
const T = { s: [`${D}/test/backup-store-crash.test.js`] };
const SYNC_IO = [
  "inFlight += n;",
  '        { const fsS = process.getBuiltinModule("node:fs"); const p = `${base}/${name}.sync`;',
  '          const fd = fsS.openSync(p, "w"); fsS.writeSync(fd, data); fsS.fsyncSync(fd); fsS.closeSync(fd); fsS.unlinkSync(p); }',
].join("\n");
// The same I/O through a NAMED ES import of node:fs, as a natural regression next to the store's `constants` import.
const NAMED_IMPORT = ["import { constants } from \"node:fs\";", "import { constants, openSync as oS, writeSync as wS, fsyncSync as fS, closeSync as cS, unlinkSync as uS } from \"node:fs\";"];
const NAMED_IO = [
  "inFlight += n;",
  "        { const p = `${base}/${name}.sync`; const fd = oS(p, \"w\"); wS(fd, data); fS(fd); cS(fd); uS(p); }",
].join("\n");
const M = [
  ["s", "the backup's I/O done synchronously on the event loop", "inFlight += n;", SYNC_IO],
  ["s", "the backup's I/O done synchronously through a named import", [NAMED_IMPORT[0], "inFlight += n;"], [NAMED_IMPORT[1], NAMED_IO]],
];
runMutants({ root, files: F, tests: T, mutants: M, timeoutMs: 900_000 });
