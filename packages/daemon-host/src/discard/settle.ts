// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Startup and live settlement of the discard journal (DC-4c; docs/design/discard-hunks.md sections 9.1, 9.4 and 10.1). The
// startup order:
//   1. the backup store's sweep, which must end `done` (orphan blobs and temporary files gone); anything else leaves the
//      discard methods unavailable and `ready()` false;
//   2. every pending release completed from its recorded intent (deletion, then finalisation), no approval asked;
//   3. every open operation settled: a pending file is `not_applied`, a replacing one `uncertain` with what its bytes were
//      consistent with when observed, and the operation `reconciled` with its audit row.
// A second start is a no-op. `ready()` is DC-4f's predicate: the sweep done, the store live (its lock held), and the
// startup settlement complete. Fail closed: a pending release whose deletion keeps failing makes every start fail, so
// no workspace is served until the store can erase it. Concurrent start() calls join one run, bound to the first
// caller's signal.
import type { Journal } from "@axis/journal";
import type { BackupStore } from "../bindings/backup-store.js";
import type { DiscardCore, SweepOutcome } from "./core.js";
import { closed, discardError, unavailable } from "./errors.js";
import type { DiscardRelease } from "./release.js";

/**
 * What a workspace file holds now: the content digest of its current bytes, or null when it is absent. The contract
 * (DC-4e implements it): read through DC-1a's anchored walk of the workspace, never following a link in any component,
 * at the journal-private path, bounded by `signal`. A port that throws or does not answer in time makes the file
 * `uncertain` with `neither`: settlement never infers a write from a failed observation.
 */
export type ObservePort = (workspaceId: string, path: string, signal: AbortSignal) => Promise<string | null>;

export interface DiscardSettlementDeps {
  readonly journal: Pick<Journal, "discardReads" | "getWorkspace">;
  readonly store: Pick<BackupStore, "sweep" | "sweepState" | "live">;
  readonly core: Pick<DiscardCore, "settle">;
  readonly release: Pick<DiscardRelease, "completePending">;
  readonly observe: ObservePort;
  /** How long one observation may take before the file counts as `neither` (default 5000 ms; 1 to 60000). */
  readonly observeTimeoutMs?: number;
  /**
   * How long all the observations of one operation may take together (default 30000 ms; 1 to 600000): past it, the rest
   * of its replacing files are `neither` without being observed, so a hung mount cannot hold startup for 200 timeouts.
   */
  readonly observeDeadlineMs?: number;
  /**
   * Removes the anchored replace's crash leftovers in one operation's own directories and counts them (DC-4e's
   * `sweepTemps`, under the project mutex). Called once per settled open operation, before its transaction; a failure
   * counts nothing and never stops the settle.
   */
  readonly sweepTemps?: (workspaceId: string, paths: readonly string[], signal: AbortSignal, o?: { readonly graceMs?: number; readonly report?: (left: number) => void }) => Promise<number>;
  /** Told a closed name (never text) when settlement cannot complete: `release_stuck`, a pending release it cannot finish. */
  readonly onDiagnostic?: (kind: "release_stuck") => void;
}

const bounded = (v: number | undefined, fallback: number, max: number): number => {
  const n = v === undefined ? fallback : v; // null is not "use the default"
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || n > max) throw new TypeError("a settlement time bound is not valid");
  return n;
};

export function createDiscardSettlement(deps: DiscardSettlementDeps) {
  const { journal } = deps;
  const timeout = bounded(deps.observeTimeoutMs, 5_000, 60_000);
  const deadline = bounded(deps.observeDeadlineMs, 30_000, 600_000);
  let settled = false;
  let starting: Promise<void> | undefined;
  /**
   * Leftovers a handler's own sweep found and could not remove, by workspace, retried at that workspace's next live
   * settlement (under the project mutex, so with no grace). In this process only: a restart does not retry them (a
   * documented residual, docs/design/discard-file-system.md section 5). Bounded: 64 workspaces, 200 paths each; an entry
   * for a workspace that is no longer READY (finalised, removing, unknown) is dropped, at its retry and whenever the cap
   * is reached, and then the oldest entry makes room: a new entry is never refused.
   */
  const retries = new Map<string, Set<string>>();
  const live = (workspaceId: string): boolean => {
    try {
      return journal.getWorkspace(workspaceId)?.state === "READY";
    } catch {
      return false;
    }
  };
  const retryOnce = async (workspaceId: string): Promise<void> => {
    const paths = retries.get(workspaceId);
    if (paths === undefined || deps.sweepTemps === undefined) return;
    if (!live(workspaceId)) {
      retries.delete(workspaceId);
      return;
    }
    // Raced against the timeout: past it, aborted (the sweep stops at its next entry) and awaited for at most the
    // timeout once more, then left behind. The entry stays for the next settlement; the mutex is released whatever the
    // file system does, so a hung call never holds the project.
    const ac = new AbortController();
    let left = 0;
    const work = Promise.resolve()
      .then(() => (deps.sweepTemps as NonNullable<typeof deps.sweepTemps>)(workspaceId, [...paths], ac.signal, { graceMs: 0, report: (n) => void (left = n) }))
      .then(() => "done" as const, () => "failed" as const);
    const within = async (ms: number): Promise<"done" | "failed" | "late"> => {
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([work, new Promise<"late">((r) => (timer = setTimeout(() => r("late"), ms) as unknown as NodeJS.Timeout))]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };
    const got = await within(timeout);
    if (got === "late") {
      ac.abort();
      await within(timeout);
      return; // kept for the next settlement
    }
    if (got === "done" && left === 0) retries.delete(workspaceId);
  };

  /** One observation, bounded: a throw, a timeout or an odd answer is `neither`. */
  const observeOne = async (workspaceId: string, path: string, before: string, after: string, budgetMs: number): Promise<"after" | "before" | "neither"> => {
    if (budgetMs <= 0) return "neither";
    const ac = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      const late = new Promise<"late">((r) => {
        timer = setTimeout(() => (ac.abort(), r("late")), Math.min(timeout, budgetMs)) as unknown as NodeJS.Timeout;
      });
      const got = await Promise.race([deps.observe(workspaceId, path, ac.signal), late]);
      // Only a primitive string equal to a digest counts: a String object, a proxy or anything coercible is `neither`.
      return typeof got !== "string" ? "neither" : got === after ? "after" : got === before ? "before" : "neither";
    } catch {
      return "neither";
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  /** Settles one open operation: observations for its replacing files first (async), then one transaction. */
  const settleOpen = async (operationId: string): Promise<void> => {
    const d = journal.discardReads.detail(operationId);
    if (d === undefined || d.operation.state !== "open") return;
    const seen = new Map<string, "after" | "before" | "neither">();
    const ends = performance.now() + deadline;
    const files = journal.discardReads.privateFiles(operationId);
    for (const f of files) {
      if (f.state === "replacing") seen.set(f.fileId, await observeOne(d.operation.workspaceId, f.path, f.beforeDigest, f.afterDigest, ends - performance.now()));
    }
    let swept: SweepOutcome | undefined;
    if (deps.sweepTemps !== undefined) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), Math.max(1, Math.min(timeout, ends - performance.now())));
      try {
        const n: unknown = await deps.sweepTemps(d.operation.workspaceId, files.map((f) => f.path), ac.signal);
        swept = typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? { removed: n } : "failed";
      } catch {
        swept = "failed"; // recorded as such: a sweep that could not run is not a sweep that removed nothing
      } finally {
        clearTimeout(timer);
      }
    }
    deps.core.settle(operationId, (fileId) => seen.get(fileId) ?? "neither", swept);
  };

  /** Every unresolved operation matching `want`, oldest first, paging past the ones settled meanwhile. */
  const each = async (want: (u: { release: string; state: string }) => boolean, fn: (id: string) => Promise<void>): Promise<void> => {
    let after = 0;
    for (;;) {
      const page = journal.discardReads.unresolved({ afterSeq: after });
      if (page.length === 0) return;
      for (const u of page) if (want(u)) await fn(u.operationId);
      after = page[page.length - 1]?.seq ?? after;
    }
  };

  const ready = (): boolean => settled && deps.store.sweepState() === "done" && deps.store.live();

  const run = async (signal: AbortSignal | undefined): Promise<void> => {
    if (deps.store.sweepState() !== "done") {
      await deps.store.sweep((op) => journal.discardReads.isLive(op), signal).catch(() => Promise.reject(unavailable()));
    }
    if (deps.store.sweepState() !== "done") throw unavailable();
    await each((u) => u.release === "pending", (id) =>
      deps.release.completePending(id).catch((e: unknown) => {
        try {
          deps.onDiagnostic?.("release_stuck"); // fail closed, and say why, in a closed word
        } catch {
          // a failing diagnostic never changes the answer
        }
        throw e;
      }),
    );
    await each((u) => u.state === "open", settleOpen);
    settled = true;
  };

  return {
    /** The startup settlement, in order; a second call (or a concurrent one) is the same settlement, then a no-op. */
    async start(signal?: AbortSignal): Promise<void> {
      if (settled) return;
      starting ??= run(signal).catch((e: unknown) => {
        starting = undefined; // a failed start may be retried (the sweep's own rule decides whether it can run again)
        throw closed(e);
      });
      return starting;
    },
    /** DC-4f's predicate for serving the discard methods. */
    ready,
    /** A handler's sweep left something (or could not run): retry it at this workspace's next live settlement. */
    retrySweep(workspaceId: string, paths: readonly string[]): void {
      if (typeof workspaceId !== "string") return;
      if (!retries.has(workspaceId) && retries.size >= 64) {
        for (const id of [...retries.keys()]) if (!live(id)) retries.delete(id);
        // Still full: the oldest entry makes room (a Map keeps insertion order).
        if (retries.size >= 64) retries.delete(retries.keys().next().value as string);
      }
      const set = retries.get(workspaceId) ?? new Set<string>();
      retries.delete(workspaceId); // re-inserted: the most recent entry is the last to be evicted
      for (const p of paths) if (set.size < 200 && typeof p === "string") set.add(p);
      retries.set(workspaceId, set);
    },
    /** How many workspaces have a sweep to retry (for tests and diagnostics). */
    pendingSweeps: (): number => retries.size,
    /**
     * Live settlement before admitting a discard, restore or release in `workspaceId` (section 10.1): its unresolved
     * operation, if any, is busy while its call still runs in this process, and is otherwise settled now, as at startup.
     */
    async settleWorkspace(workspaceId: string, running: (operationId: string) => boolean): Promise<void> {
      try {
        if (!ready()) throw unavailable();
        await retryOnce(workspaceId);
        // The workspace's one unresolved operation, looked up as such: not its newest, since a release of an older
        // operation takes no new sequence.
        const latest = journal.discardReads.unresolvedIn(workspaceId);
        if (latest === undefined) return;
        if (running(latest.operationId)) throw discardError("operation_busy");
        if (latest.release === "pending") await deps.release.completePending(latest.operationId);
        else await settleOpen(latest.operationId);
      } catch (e) {
        throw closed(e);
      }
    },
  };
}
export type DiscardSettlement = ReturnType<typeof createDiscardSettlement>;
