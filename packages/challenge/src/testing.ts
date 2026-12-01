// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// TEST-ONLY (the package's `./testing` export; no shipped file may import it): a manager's challenge record by its id, so a
// test can prove that every state-changing method bumps the record's generation (what a deferred spend relies on).
import { sha256Hex } from "./crypto.js";
import { RECORDS } from "./internal.js";

/** A read-only view of one record, kept by reference: it stays readable after the manager drops the record. */
export interface RecordView {
  readonly generation: number;
  readonly state: string;
}

/** The record of `challengeId` in `manager`, or undefined. */
export function recordOf(manager: object, challengeId: string): RecordView | undefined {
  const rec = RECORDS.get(manager)?.get(sha256Hex(challengeId));
  if (rec === undefined) return undefined;
  return { get generation() { return rec.generation; }, get state() { return rec.state; } };
}
