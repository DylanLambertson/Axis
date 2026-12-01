// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The typed module rule against its attack corpus, part 1 of 3 (module-typed-attacks.mjs); the parts run in parallel.
import { test } from "node:test";
import { checkCorpus, runSlice } from "./module-typed-attacks.mjs";

test("the attack corpus is well formed", () => checkCorpus());
runSlice(test, 0, 3);
