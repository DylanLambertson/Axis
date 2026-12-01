// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-4f: the discard methods' composition, ONE of each per host (docs/design/discard-workspace-removal.md, section 5):
// the backup store, the core, the release, the discard's file system, the settlement, the running registry, the backup
// admission, the removal and its recovery, all over the host's ONE project mutex (built here first and given to the
// worktrees binding, so `remove`, the composer's write lock and the discard handlers wait on the same instance) and the
// host's ONE files call limit.
// - `composeDiscard` runs in `afterStorage`, synchronously: it builds the mutex and the facades `remove` needs.
// - `serve` runs in `beforeReady`: it STARTS the composition in the background (the store opening, the settlement's
//   startup pass, then the recovery of interrupted removals) and returns the five handlers and `releaseBackup`'s content
//   hook at once. The host's ready never waits for it; until it is ready every one of the five, the release's hook and
//   `remove` answer E_UNAVAILABLE, and after a failed start they stay so (a closed reason, logged) until a restart.
// - Not Linux: no store, no backups; the five answer E_UNAVAILABLE and `remove` gets no removal (nothing to erase).
import { withTransaction, type AuditEventInput, type InstanceLock } from "@axis/audit";
import { DaemonError, type ApprovalContentHook, type Handler } from "@axis/daemon";
import type { Journal, Workspace } from "@axis/journal";
import type { DatabaseSync } from "node:sqlite";
import { openBackupStore, type BackupStore } from "./bindings/backup-store.js";
import { createDiscardFs } from "./bindings/discard-fs.js";
import type { FilesCallLimit } from "./bindings/files-admission.js";
import { createDiscardCore } from "./discard/core.js";
import { createDiscardHunksHandler } from "./discard/discard-handler.js";
import { createDiscardReads } from "./discard/reads.js";
import { createReleaseContentHook } from "./discard/release-content.js";
import { createReleaseHandler } from "./discard/release-handler.js";
import { createDiscardRelease, journalTx } from "./discard/release.js";
import { recoverRemovals } from "./discard/removal-recovery.js";
import { createDiscardRemoval, createRemovalRecovery, type DiscardRemoval } from "./discard/removal.js";
import { createRestoreHandler } from "./discard/restore-handler.js";
import { createBackupAdmission, createRunningRegistry } from "./discard/running.js";
import { createDiscardSettlement } from "./discard/settle.js";
import { projectGated, type ProjectTrustGate } from "./gate/project-trust.js";
import type { Logger } from "./log/logger.js";
import type { ReviewService } from "./ports/review.js";
import type { DiscardReadiness } from "./worktrees/discard-ready.js";
import { worktreeFailure } from "./worktrees/errors.js";
import { ProjectMutex } from "./worktrees/project-mutex.js";

/** The per-file bound of a discard or restore (discard-hunks.md section 9.3). */
export const DISCARD_FILE_BYTES = 16 * 1024 * 1024;
export const DISCARD_METHODS = ["discardHunks", "restoreBackup", "releaseBackup", "discardOperations", "discardOperation"] as const;
export type DiscardMethodName = (typeof DISCARD_METHODS)[number];
/** The rows with project trust (`userRule(2, "project")`); the release is not gated: it erases only Axis's own backups. */
const GATED_WRITES: ReadonlySet<string> = new Set<DiscardMethodName>(["discardHunks", "restoreBackup"]);

export interface DiscardCompositionDeps {
  readonly journal: Journal;
  readonly db: DatabaseSync;
  /** The SEALED writer (`compose.ts` composerWriter): every discard row refuses once shutdown began. */
  readonly writer: { append(e: AuditEventInput): unknown };
  readonly dataDir: string;
  readonly platform: NodeJS.Platform;
  readonly uid: number | undefined;
  /** The host's monotonic clock (ms): the trust gate's tickets and the removal's budget. */
  readonly monotonic: () => number;
  readonly logger: Pick<Logger, "error" | "warn"> | undefined;
  /** The host's cleanups: the composition adds its own stop (the start aborted, the store closed). */
  readonly cleanups: Array<() => void>;
}

export interface DiscardServingDeps {
  readonly lock: InstanceLock | undefined;
  readonly filesLimit: FilesCallLimit;
  readonly review: ReviewService;
  readonly runs: { hasActiveRun(workspaceId: string): boolean };
  readonly gate: ProjectTrustGate;
  readonly revoked: { isRevoked(subject: { readonly windowId: string; readonly workspaceId?: string }): boolean };
  readonly scan: (text: string) => Promise<number>;
  /** The positive proof that git's removal of a REMOVING workspace is done (the worktrees binding's). */
  readonly gitRemovalDone: (ws: Workspace) => Promise<boolean>;
  readonly onPreview?: (target: string, contentDigest: string, text: string) => void;
}

export interface DiscardServing {
  readonly handlers: Readonly<Record<DiscardMethodName, Handler>>;
  readonly content: { readonly releaseBackup: ApprovalContentHook };
  /** Settles when the start has finished, ready or failed (tests; the host never waits on it). */
  readonly started: Promise<DiscardReadiness>;
}

export interface DiscardComposition {
  /** The host's one project mutex. */
  readonly mutex: ProjectMutex;
  /** Spread into `createWorktreesBinding`: the mutex and, on Linux, the removal and its readiness. */
  readonly worktreesDeps: {
    readonly mutex: ProjectMutex;
    readonly discardRemoval?: Pick<DiscardRemoval, "busy" | "counts" | "erase">;
    readonly discardReady?: () => DiscardReadiness;
  };
  readonly readiness: () => DiscardReadiness;
  /** Called ONCE, from `beforeReady`. */
  serve(deps: DiscardServingDeps): DiscardServing;
}

const unavailable = (): DaemonError => new DaemonError("E_UNAVAILABLE", "The discard is unavailable now");

/** The parts that exist once the store is open (one of each). */
interface Live {
  readonly store: BackupStore;
  readonly removal: DiscardRemoval;
  readonly handlers: Readonly<Record<DiscardMethodName, Handler>>;
  readonly settlement: { ready(): boolean };
}

export function composeDiscard(deps: DiscardCompositionDeps): DiscardComposition {
  const mutex = new ProjectMutex();
  const linux = deps.platform === "linux" && process.platform === "linux";
  let state: DiscardReadiness = "starting";
  let live: Live | undefined;
  let served = false;
  const stop = new AbortController();
  const readiness = (): DiscardReadiness => (state === "ready" && live?.settlement.ready() !== true ? "starting" : state);
  // remove's view: the live removal once ready; before that `remove` is refused by its readiness first, so these only
  // fail closed (a call that slipped past it erases nothing).
  const removal: Pick<DiscardRemoval, "busy" | "counts" | "erase"> = Object.freeze({
    busy: (id: string) => (live === undefined ? true : live.removal.busy(id)),
    counts: (id: string) => {
      if (live === undefined) throw worktreeFailure("E_UNAVAILABLE", "discard_starting");
      return live.removal.counts(id);
    },
    erase: (id: string, signal: AbortSignal) => (live === undefined ? Promise.reject(worktreeFailure("E_UNAVAILABLE", "discard_starting")) : live.removal.erase(id, signal)),
  });
  deps.cleanups.push(() => {
    stop.abort();
    void live?.store.close().catch(() => undefined);
  });

  function serve(s: DiscardServingDeps): DiscardServing {
    if (served) throw new TypeError("the discard composition is served once");
    served = true;
    // Each method's handler for the host: E_UNAVAILABLE until ready, then the live one. The two project-gated writes'
    // facades are marked gated (the coverage check): each either refuses before any effect or runs the live handler,
    // which is itself gated and admits through the trust gate right before its first effect.
    const facade = Object.fromEntries(
      DISCARD_METHODS.map((m) => {
        const h: Handler = (context, payload) => (live === undefined || readiness() !== "ready" ? Promise.reject(unavailable()) : live.handlers[m](context, payload));
        return [m, GATED_WRITES.has(m) ? projectGated(h) : h];
      }),
    ) as Record<DiscardMethodName, Handler>;
    const content = createReleaseContentHook({ journal: deps.journal, mutex, ready: () => readiness() === "ready", ...(s.onPreview === undefined ? {} : { onPreview: s.onPreview }) });
    if (!linux) {
      state = "failed";
      return { handlers: Object.freeze(facade), content: { releaseBackup: content }, started: Promise.resolve(state) };
    }
    const started = start(s).then(
      (): DiscardReadiness => (state = "ready"),
      (): DiscardReadiness => {
        state = "failed";
        deps.logger?.error("request.failed", { reason: "discard_start_failed" });
        return state;
      },
    );
    return { handlers: Object.freeze(facade), content: { releaseBackup: content }, started };
  }

  async function start(s: DiscardServingDeps): Promise<void> {
    if (s.lock === undefined) throw new TypeError("no instance lock");
    const store = await openBackupStore(deps.dataDir, { lock: s.lock, uid: deps.uid, platform: deps.platform });
    try {
      const transact = <T>(fn: () => T): T => withTransaction(deps.db, fn);
      const core = createDiscardCore({ journal: deps.journal, audit: deps.writer, transact, store, now: deps.monotonic });
      const release = createDiscardRelease({ journal: deps.journal, audit: deps.writer, tx: journalTx(deps.db), store });
      const fs = createDiscardFs({ journal: deps.journal, limit: s.filesLimit, platform: deps.platform, maxFileBytes: DISCARD_FILE_BYTES });
      const settlement = createDiscardSettlement({
        journal: deps.journal, store, core, release, observe: fs.observe, sweepTemps: fs.sweepTemps,
        onDiagnostic: (kind) => deps.logger?.warn("request.failed", { reason: kind }),
      });
      const running = createRunningRegistry();
      const onDefect = (kind: string): void => deps.logger?.error("request.failed", { reason: `discard_${kind}` });
      const handlerDeps = {
        review: s.review, journal: deps.journal, runs: s.runs, scan: s.scan, mutex, settlement, running, admission: createBackupAdmission(),
        gate: s.gate, revoked: s.revoked, core, fs, sweepTemps: fs.sweepTemps, observe: fs.observe, onDefect,
      };
      const reads = createDiscardReads({ journal: deps.journal, onDefect });
      const handlers = Object.freeze({
        discardHunks: createDiscardHunksHandler(handlerDeps),
        restoreBackup: createRestoreHandler(handlerDeps),
        releaseBackup: createReleaseHandler({ journal: deps.journal, mutex, settlement, running, release, onDefect }),
        discardOperations: reads.discardOperations,
        discardOperation: reads.discardOperation,
      });
      const removalDeps = { journal: deps.journal, settlement, release, running, now: deps.monotonic };
      await settlement.start(stop.signal);
      live = { store, removal: createDiscardRemoval(removalDeps), handlers, settlement };
      // Interrupted removals, after the settlement (their pending releases are complete) and before `ready`: each under its
      // project's mutex; one that fails is reported and left REMOVING, the others go on.
      await recoverRemovals({
        journal: deps.journal, removal: createRemovalRecovery(removalDeps), gitRemovalDone: s.gitRemovalDone, mutex, transact, audit: deps.writer,
        onDiagnostic: (kind) => deps.logger?.warn("request.failed", { reason: kind }),
      }, stop.signal);
    } catch (e) {
      live = undefined;
      await store.close().catch(() => undefined);
      throw e;
    }
  }

  return Object.freeze({
    mutex,
    worktreesDeps: linux ? { mutex, discardRemoval: removal, discardReady: readiness } : { mutex },
    readiness,
    serve,
  });
}
