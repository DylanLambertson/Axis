// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-4e (docs/design/discard-hunks.md sections 5 and 10.1): what a file holds now, for settlement, and the sweep of the
// anchored replace's temporary files a crash left behind. Both go through the discard's own file system
// (`discard-fs.ts`): DC-1a's admission, one name through a handle at every step, never a link followed.
import { contentDigest, openContained, openContainedDir, resolveTarget } from "@axis/broker";
import { ROOT_ID, type DiscardFs } from "./discard-fs.js";

/** The broker's temporary name, exactly: 32 hex digits since DC-4a, 16 before it (RR-103 names both lengths). */
export const TEMP_NAME = /^\.axis-swap-(?:[0-9a-f]{16}|[0-9a-f]{32})\.tmp$/;
/** Parent directories one sweep visits (one operation's files are at most 200). */
export const MAX_SWEEP_PARENTS = 200;
/** Entries examined per directory: a directory of 100,000 entries is examined only this far, never stalls the settle. */
export const MAX_SWEEP_SCAN = 4_096;
/** A temporary file younger than this is left alone, whatever wrote it (a writer that does not hold the project mutex). */
export const SWEEP_GRACE_MS = 60_000;

/**
 * The digest of what `path` holds now, or null. Null for a missing file, a link anywhere in the path, anything that is
 * not a regular file (a FIFO or a device is opened non-blocking and refused by its `fstat` before any read; a directory
 * likewise), a file over the per-file bound (refused by size, never read), a file that changed while it was read (its
 * size or time moved, or the read was short or long), a workspace that is not admitted, and any refusal or abort.
 * Settlement turns null into `neither`. The read is through the opened descriptor only; it is at most the per-file bound,
 * so the signal is checked before and after it rather than between chunks.
 */
export function createObserve(dfs: DiscardFs) {
  return async (workspaceId: string, path: string, signal: AbortSignal): Promise<string | null> => {
    try {
      return await dfs.withWorkspace(workspaceId, signal, async (call) => {
        const t = await resolveTarget(call.deps, ROOT_ID, path, "read");
        if (t.realSegments.join("/") !== t.segments.join("/")) return null;
        const o = await openContained(call.deps, t, "read");
        try {
          if (o.stat.kind !== "file" || o.stat.size > dfs.max || t.before?.id !== o.stat.id) return null;
          if (signal.aborted) return null;
          const bytes = await o.file.read(dfs.max + 1);
          if (signal.aborted) return null;
          const last = await o.file.stat();
          if (bytes.length > dfs.max || bytes.length !== last.size || last.size !== o.stat.size || last.mtime !== o.stat.mtime || last.id !== o.stat.id) return null;
          return contentDigest(bytes);
        } finally {
          await o.file.close().catch(() => undefined);
        }
      });
    } catch {
      return null;
    }
  };
}

const devOf = (id: string): string => id.slice(0, id.indexOf(":"));

/**
 * Removes the anchored replace's temporary files a crash left next to one operation's files: only in the directories of
 * THAT operation's journal paths (at most 200), each opened through the anchor with no link followed and on the root's
 * own device (never across a mount), examining at most `MAX_SWEEP_SCAN` entries each. A file is removed only when its name
 * is exactly the temporary pattern, it is a regular file with one link, owned by the daemon, within the per-file bound,
 * and older than the grace. Returns how many were removed (the settle's outcome row counts them; no path is recorded).
 * The caller holds the project mutex and calls it only for an operation that is settled or ended, never a running one.
 */
export async function sweepTemps(dfs: DiscardFs, workspaceId: string, paths: readonly string[], signal: AbortSignal): Promise<number> {
  const parents = [...new Set(paths.map((p) => posix(p)))].slice(0, MAX_SWEEP_PARENTS);
  return dfs.withWorkspace(workspaceId, signal, async (call) => {
    const rootDev = devOf(call.deps.anchor?.id ?? "");
    const unlink = call.deps.fs.unlink?.bind(call.deps.fs);
    if (unlink === undefined || rootDev === "") return 0;
    let removed = 0;
    for (const dir of parents) {
      if (signal.aborted) break;
      try {
        const t = await resolveTarget(call.deps, ROOT_ID, dir, "dir");
        if (t.realSegments.join("/") !== t.segments.join("/")) continue;
        const open = await openContainedDir(call.deps, t);
        try {
          const base = open.dir.childBase();
          if (base === undefined || devOf(open.stat.id) !== rootDev) continue;
          let examined = 0;
          const found: Buffer[] = [];
          for await (const { raw } of open.dir.names()) {
            if (++examined > MAX_SWEEP_SCAN) break;
            if (TEMP_NAME.test(raw.toString("latin1"))) found.push(raw);
          }
          for (const raw of found) {
            const st = await open.dir.lstatChild(raw).catch(() => undefined);
            if (st === undefined || st.kind !== "file" || st.nlink !== 1 || st.uid !== dfs.ids().uid || st.size > dfs.max) continue;
            const ageMs = dfs.now() - Number(BigInt(st.mtime) / 1_000_000n);
            if (!(ageMs >= SWEEP_GRACE_MS)) continue;
            await unlink(`${base}/${raw.toString("latin1")}`).then(() => void removed++, () => undefined);
          }
        } finally {
          await open.dir.close().catch(() => undefined);
        }
      } catch {
        // a directory that cannot be opened safely is skipped, never forced
      }
    }
    return removed;
  });
}

function posix(p: string): string {
  const i = p.lastIndexOf("/");
  return i <= 0 ? "." : p.slice(0, i);
}
