// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The typed module rule against its attack corpus, part 3 of 3 (module-typed-attacks.mjs); the parts run in parallel.
import { test } from "node:test";
import { runSlice } from "./module-typed-attacks.mjs";

runSlice(test, 2, 3);
