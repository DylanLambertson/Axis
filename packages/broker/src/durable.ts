// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-4a (docs/design/discard-hunks.md section 0): the durability steps both writers share. A file system that cannot sync
// refuses the write (`fs-error`) before anything is replaced; it is never skipped silently.
import { BrokerError, denied } from "./errors.js";
import type { BrokerFile } from "./fs.js";

/** A failure at or after the rename: the name may hold the new content or the old. Never reported as written or unchanged. */
export const possiblyWritten = (lostChange?: boolean): BrokerError =>
  new BrokerError("E_UNAVAILABLE", "possibly-written", "the write may or may not have replaced the file", lostChange === undefined ? {} : { lostChange });
/** A temporary file that could not be removed after a refused write: the refusal stands and the leftover is said. */
export const tempLeft = (refusal?: string): BrokerError =>
  new BrokerError("E_UNAVAILABLE", "temp-left", "a temporary file could not be removed", refusal === undefined ? {} : { refusal });

export async function syncFile(file: BrokerFile): Promise<void> {
  if (file.sync === undefined) throw denied("fs-error", "the file system cannot sync a file");
  await file.sync();
}

/** A write that may have replaced the file is audited as an effect whose outcome is unknown, never as none. Rethrows. */
export function unknownEffect(e: unknown, stats: { effects: number; endedBy: string | null }): never {
  if (e instanceof BrokerError && e.reason === "possibly-written") {
    stats.effects++;
    stats.endedBy = "possibly-written";
  }
  throw e;
}
