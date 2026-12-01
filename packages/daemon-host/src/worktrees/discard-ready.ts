// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// `remove` and the discard composition (DC-4f): a workspace's discard backups are erased by its removal, so on a host that
// composes the discard methods `remove` runs only once their store is ready. Until then (the store opening, the startup
// settlement running) it answers `discard_starting`; when the composition FAILED to start (the store cannot open, the
// settlement failed) it answers `discard_store_unavailable` and stays so until a restart, rather than removing the
// worktree and leaving backups no erase can reach. Both before any approval is issued or spent (the content hook) and
// again in `remove` itself. A host that does not compose the discard (not Linux) passes no readiness: no backups exist.
import { worktreeFailure } from "./errors.js";

export type DiscardReadiness = "ready" | "starting" | "failed";

/** Throws the closed `E_UNAVAILABLE` answer unless the discard composition is ready; absent readiness: nothing composed. */
export function assertDiscardReady(readiness: (() => DiscardReadiness) | undefined): void {
  if (readiness === undefined) return;
  const now = readiness();
  if (now === "ready") return;
  throw worktreeFailure("E_UNAVAILABLE", now === "failed" ? "discard_store_unavailable" : "discard_starting");
}
