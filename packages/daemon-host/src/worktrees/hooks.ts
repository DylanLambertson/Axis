// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import { createHash } from "node:crypto";
import type { ApprovalContentHook } from "@axis/daemon";
import type { Journal } from "@axis/journal";
import type { RunsService } from "../ports/runs.js";
import type { WorktreeLocator } from "../ports/worktree-locator.js";
import { assertDiscardReady, type DiscardReadiness } from "./discard-ready.js";
import { worktreeFailure } from "./errors.js";
import { assertNoActiveRun, liveWorkspace } from "./guards.js";
import { gitRemovalDone } from "./removal-proof.js";
import type { ProjectMutex } from "./project-mutex.js";
import type { ManagerShape } from "./shapes.js";

export interface WorktreeHookDeps {
  readonly journal: Pick<Journal, "getWorkspace" | "listRuns" | "getProject"> & { readonly discardReads?: Pick<Journal["discardReads"], "retained"> };
  readonly runs: Pick<RunsService, "hasActiveRun">;
  readonly locator: WorktreeLocator;
  readonly manager: Pick<ManagerShape, "previewDiscard" | "assertNoDrift" | "list">;
  readonly mutex: ProjectMutex;
  /** True for a workspace the last reconcile reported: no dialog is shown for a call that will be refused. */
  readonly needsAttention: (workspaceId: string, method?: string) => boolean;
  /**
   * Told what a call would discard, in words, at the moment its content digest was taken (under the lock). The
   * gate's `describe` callback shows it in the native dialog (`gate/worktrees-confirm.ts`). Display text only,
   * built from the branch the host named and counts, never from file names.
   */
  readonly onPreview?: (target: string, contentDigest: string, text: string, fingerprint?: string) => void;
  /** DC-4f: the counts bound into `remove`'s digest, handed to `remove` (`WorktreesServiceDeps.confirmedCounts`). */
  readonly confirmCounts?: (workspaceId: string, counts: { readonly operations: number; readonly bytes: number }) => void;
  /**
   * DC-4f: a discard or restore of the workspace still running. `remove` refuses it here, before its approval is issued
   * or spent (the gate spends before the handler runs), so the refusal costs the user nothing; `remove` checks again.
   */
  readonly discardBusy?: (workspaceId: string) => boolean;
  /** DC-4f: the discard composition's readiness (`discard-ready.ts`); `remove` is refused before any spend unless ready. */
  readonly discardReady?: () => DiscardReadiness;
}

/** The line's count of discard backups (DC-4f): first, so a cut line never loses it. Counts only. */
export const backupsLine = (backups: number, bytes: number): string => `${backups} discard backups will be permanently erased (${bytes} bytes).`;

/** The room the native summary leaves remove's line after its action prefix (`axis.worktrees/1.remove: `, 192 in all). */
export const REMOVE_LINE_MAX = 192 - "axis.worktrees/1.remove: ".length;

/**
 * What remove's line drops the branch part for: what the native summary refuses anywhere in its detail (and would then
 * replace the WHOLE line with the bare target), and what it would show but no one can see or tell apart: a default
 * ignorable code point (a variation selector, the combining grapheme joiner, a Hangul filler) or a noncharacter.
 */
const UNSAFE_REST = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029\p{Default_Ignorable_Code_Point}\p{Noncharacter_Code_Point}]/u;

/**
 * remove's line: the count whole and first (daemon-made digits and fixed words), then the rest, judged ALONE: a rest with any
 * character the summary refuses is dropped, never the count; a rest too long is cut at ITS end, by UTF-16 units but never
 * inside a surrogate pair, so the summary (which cuts in the middle) never has to cut.
 */
export function removeLine(count: string, rest: string): string {
  const room = REMOVE_LINE_MAX - count.length - 1;
  const clean = rest.replace(/\p{Z}+/gu, " ").trim();
  if (room <= 1 || clean.length === 0 || UNSAFE_REST.test(clean)) return count;
  if (clean.length <= room) return `${count} ${clean}`;
  let kept = "";
  for (const cp of clean) {
    if (kept.length + cp.length > room - 1) break;
    kept += cp;
  }
  return `${count} ${kept}…`;
}

/**
 * `remove`'s content digest (DC-4f): the workspace's state (FINALISED, or REMOVING), the dirty scan's fingerprint (or, with
 * git's removal proven done, the removal in progress) AND the workspace's discard backups by count and bytes, so the
 * manager's own content check at execute refuses a confirmation shown in another state or with other numbers.
 */
export function removeDigest(workspaceId: string, state: string, scan: string | "removing", backups: number, bytes: number): string {
  return createHash("sha256").update(JSON.stringify({ workspaceId, state, scan, backups, bytes })).digest("hex");
}

/** What a workspace discard call would lose, as one short line of counts (no file names, nothing an agent wrote). */
function previewText(branch: string, scan: { dirty: readonly unknown[]; skippedLarge: readonly string[]; ignored: readonly string[]; skippedUnsupported: readonly string[] }): string {
  const unbacked = scan.skippedLarge.length + scan.ignored.length + scan.skippedUnsupported.length;
  return `${branch}: ${scan.dirty.length} changed, ${unbacked} not backed up`;
}

/**
 * The approval content hooks of `finalise` and `remove` (design section 7.2, `docs/packages/daemon-host.md` "Calling
 * `@axis/worktrees` from the daemon"). The target is `workspace:<id>`, never a path. `withLock(fn)` takes the project
 * mutex, refuses while a run is active (BEFORE `fn`, so a refusal never spends an approval), checks that the git
 * configuration did not drift (`assertNoDrift`), then hands `fn` the `previewDiscard` fingerprint as the content
 * digest: the same read at issue and again at execute under the same lock, so a file added, removed or changed after
 * the user confirmed makes the spend refuse. The handler then runs inside this lock (the mutex is re-entrant for
 * it). A workspace the caller cannot name is `E_NOT_FOUND` and nothing is issued.
 */
export function createWorktreeContentHooks(deps: WorktreeHookDeps): { readonly finalise: ApprovalContentHook; readonly remove: ApprovalContentHook } {
  /**
   * Everything that would make the handler refuse, checked BEFORE a challenge or a dialog exists (and again at execute,
   * before the spend): an unknown workspace, one needing attention, one in the wrong state. The errors are `DaemonError`s
   * with the codes they should have on the wire (`E_NOT_FOUND`, `E_UNAVAILABLE`, `E_CONFLICT`), which the daemon maps once
   * it answers a content hook's refusal as a closed error instead of `E_INTERNAL` (a daemon change, not made here).
   */
  const check = (id: string, needs: "READY" | "FINALISED"): ReturnType<typeof liveWorkspace> => {
    const ws = liveWorkspace(deps.journal, id);
    if (deps.needsAttention(ws.id, needs === "READY" ? "finalise" : "remove")) throw worktreeFailure("E_UNAVAILABLE", "needs_attention");
    // A removal that stopped (DC-4f) is resumed by a new `remove`, under its own confirmation.
    if (needs === "FINALISED" && ws.state === "REMOVING") return ws;
    if (ws.state !== needs) throw worktreeFailure("E_CONFLICT", needs === "FINALISED" ? "not_finalised" : ws.state === "FINALISED" ? "already_finalised" : "not_ready");
    return ws;
  };
  const make = (needs: "READY" | "FINALISED"): ApprovalContentHook => (context, payload) => {
    // Only the user's own attested connection can see a workspace: anyone else gets the same answer as for an unknown one.
    if (context.identity.actor !== "user") throw worktreeFailure("E_NOT_FOUND");
    const id = (payload as { id?: unknown }).id;
    if (typeof id !== "string") throw worktreeFailure("E_INVALID_ARGUMENT");
    const first = check(id, needs);
    const target = `workspace:${first.id}`;
    return {
      target,
      withLock: <T>(fn: (contentDigest: string) => Promise<T>): Promise<T> =>
        deps.mutex.run(
          first.projectId,
          async () => {
            const ws = check(id, needs);
            assertNoActiveRun(deps.journal, deps.runs, ws.id);
            if (needs === "FINALISED") assertDiscardReady(deps.discardReady);
            if (needs === "FINALISED" && deps.discardBusy?.(ws.id) === true) throw worktreeFailure("E_CONFLICT", "operation_busy");
            const kept = needs === "FINALISED" ? deps.journal.discardReads?.retained(ws.id) : undefined;
            // A removal whose git step is PROVEN done (REMOVING, the recorded path absent and git no longer listing it): only
            // the backups are left to erase. A worktree that merely cannot be located needs attention.
            const ref = await deps.locator.locate(ws.id).catch(async (e: unknown) => {
              if (ws.state !== "REMOVING") throw e;
              if (await gitRemovalDone(deps, ws)) return undefined;
              throw worktreeFailure("E_UNAVAILABLE", "needs_attention");
            });
            if (kept !== undefined) deps.confirmCounts?.(ws.id, kept);
            if (ref === undefined) {
              const digest = removeDigest(ws.id, ws.state, "removing", kept?.operations ?? 0, kept?.bytes ?? 0);
              deps.onPreview?.(target, digest, `Removal in progress: ${backupsLine(kept?.operations ?? 0, kept?.bytes ?? 0)}`);
              return fn(digest);
            }
            const expected = { path: ref.workTree, id: ws.id };
            await deps.manager.assertNoDrift(ref.workTree, expected);
            const scan = await deps.manager.previewDiscard(ref.workTree, expected);
            if (kept === undefined) {
              deps.onPreview?.(target, scan.fingerprint, previewText(ws.branch, scan));
              return fn(scan.fingerprint);
            }
            const digest = removeDigest(ws.id, ws.state, scan.fingerprint, kept.operations, kept.bytes);
            // The count first, and only when there are backups: a removal with none shows the line it always showed.
            const line = kept.operations > 0 ? removeLine(backupsLine(kept.operations, kept.bytes), previewText(ws.branch, scan)) : previewText(ws.branch, scan);
            deps.onPreview?.(target, digest, line, scan.fingerprint);
            return fn(digest);
          },
          context.signal,
        ),
    };
  };
  return { finalise: make("READY"), remove: make("FINALISED") };
}
