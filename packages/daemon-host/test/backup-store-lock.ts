// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The backup store tests' instance locks: one per data directory, as the daemon holds one, released after the file.
import { acquireInstanceLock, type InstanceLock } from "@axis/audit";

const locks = new Map<string, InstanceLock>();
/** The held lock on `dir`, acquired once. */
export function lockFor(dir: string): InstanceLock {
  let l = locks.get(dir);
  if (l === undefined || !l.held) {
    l = acquireInstanceLock(dir);
    locks.set(dir, l);
  }
  return l;
}
export function releaseLocks(): void {
  for (const l of locks.values()) l.release();
  locks.clear();
}
