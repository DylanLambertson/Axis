// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3p P5: the workflow's check that every level 1 run recorded every one of its checks (passed or failed), so no run can pass
// by skipping one. It prints the failed checks of each run; it fails only on a missing or incomplete record.
//
//   node apps/desktop/conformance/record.mjs <the conformance work directory>
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LEVEL1_LOAD, LEVEL1_REFUSE, checkRecord } from "./checks.mjs";

const work = process.argv[2];
if (work === undefined) throw new Error("record: the work directory is required");
for (const [file, expected] of [["level1-good-load.json", LEVEL1_LOAD], ["level1-tampered-refuse.json", LEVEL1_REFUSE], ["level1-extra-refuse.json", LEVEL1_REFUSE]]) {
  const failed = checkRecord(JSON.parse(readFileSync(join(work, file), "utf8")), expected);
  console.log(`${file}: every check ran; failed: ${failed.join(", ") || "none"}`);
}
