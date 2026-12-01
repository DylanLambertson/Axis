// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The link from a manager to its records, for the test-only accessor (`testing.ts`, the package's `./testing` export).
// Not exported by `index.ts`; only this package's files import it (a source pin), and no shipped file imports
// `@axis/challenge/testing` (imports-rules).
import type { Record_ } from "./types.js";

export const RECORDS = new WeakMap<object, ReadonlyMap<string, Record_>>();
