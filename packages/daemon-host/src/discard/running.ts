// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard calls running in this process, by workspace (DC-4e, docs/design/discard-workspace-removal.md section 8): ONE
// registry per host, shared by every discard, restore and release handler and by live settlement. A call enters it before
// the core's first effect and leaves it in a `finally`, so live settlement never settles an operation whose call still runs
// (`settleWorkspace`'s `running`), however that call ended.

export interface RunningRegistry {
  /** Registers one running call for the workspace; the returned leave is idempotent and must run in a `finally`. */
  enter(workspaceId: string): () => void;
  /** True while any call registered for the workspace has not left. */
  has(workspaceId: string): boolean;
}

export function createRunningRegistry(): RunningRegistry {
  const counts = new Map<string, number>();
  return {
    enter(workspaceId) {
      counts.set(workspaceId, (counts.get(workspaceId) ?? 0) + 1);
      let left = false;
      return () => {
        if (left) return;
        left = true;
        const n = (counts.get(workspaceId) ?? 1) - 1;
        if (n <= 0) counts.delete(workspaceId);
        else counts.set(workspaceId, n);
      };
    },
    has: (workspaceId) => (counts.get(workspaceId) ?? 0) > 0,
  };
}

/** Section 9.3's daemon-wide admission: at most 32 MiB of backup bytes in flight across every workspace. */
export const BACKUP_ADMISSION_BYTES = 32 * 1024 * 1024;

export interface BackupAdmission {
  /** Admits `bytes` of backup in flight, or answers undefined (the call refuses `E_UNAVAILABLE`, nothing written). */
  acquire(bytes: number): (() => void) | undefined;
  /** Bytes admitted now (tests). */
  readonly inFlight: number;
}

/** ONE per host, shared by the discard and the restore, as the running registry is. */
export function createBackupAdmission(limit = BACKUP_ADMISSION_BYTES): BackupAdmission {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("a backup admission limit is a positive integer");
  let inFlight = 0;
  return {
    acquire(bytes) {
      if (!Number.isSafeInteger(bytes) || bytes < 0 || inFlight + bytes > limit) return undefined;
      inFlight += bytes;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        inFlight -= bytes;
      };
    },
    get inFlight() {
      return inFlight;
    },
  };
}
