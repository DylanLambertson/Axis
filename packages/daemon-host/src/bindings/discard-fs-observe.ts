// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-4e (docs/design/discard-file-system.md sections 4 and 5): what a file holds now, for settlement, and the sweep of the
// anchored replace's temporary files a crash left behind. Both run inside the discard's own file system call
// (`discard-fs.ts` builds them over its internals): DC-1a's admission, one name through a handle at every step, never a
// link followed.
import { posix } from "node:path";
import { contentDigest, openContained, openContainedDir, resolveTarget } from "@axis/broker";
import type { DiscardCall } from "./discard-fs.js";

/** The registry id of the one admitted root of a discard call. */
export const ROOT_ID = "discard-root";
/** The broker's temporary name, exactly: 32 hex digits since DC-4a, 16 before it (RR-103 names both lengths). */
export const TEMP_NAME = /^\.axis-swap-(?:[0-9a-f]{16}|[0-9a-f]{32})\.tmp$/;
/** Parent directories one sweep visits (one operation's files are at most 200). */
export const MAX_SWEEP_PARENTS = 200;
/** Entries examined per directory: a directory of 100,000 entries is examined only this far, never stalls the settle. */
export const MAX_SWEEP_SCAN = 4_096;
/** A temporary file younger than this is left alone, whatever wrote it (a writer that does not hold the project mutex). */
export const SWEEP_GRACE_MS = 60_000;

/** What the discard's file system lends these two functions (module-internal). */
export interface DiscardInner {
  withCall<T>(workspaceId: string, signal: AbortSignal, work: (call: DiscardCall) => Promise<T>): Promise<T>;
  readonly max: number;
  ids(): { readonly uid: number; readonly gid: number };
  now(): number;
  mountId(fd: number): Promise<string | undefined>;
}

/** The ONE spelling of a path's directory, for intake and the sweep alike: "." for a file at the root. */
export function parentDir(path: string): string {
  const d = posix.dirname(path);
  return d === "" ? "." : d;
}

const sameSegments = (t: { readonly segments: readonly string[]; readonly realSegments: readonly string[] }): boolean => t.realSegments.join("/") === t.segments.join("/");

/**
 * The digest of what `path` holds now, or null. Null for a missing file, a link anywhere in the path, anything that is
 * not a regular file (a FIFO or a device is opened non-blocking and refused by its `fstat` before any read; a directory
 * likewise), a file over the per-file bound (refused by size, never read), a file that changed while it was read (its
 * size, time or identity moved, or the read was short or long), a workspace that is not admitted, and any refusal or
 * abort. Settlement turns null into `neither`. The read is through the opened descriptor only and at most the file's size
 * plus one byte, itself at most the per-file bound; the signal is checked before and after it.
 */
export function createObserveIn(inner: DiscardInner) {
  return async (workspaceId: string, path: string, signal: AbortSignal): Promise<string | null> => {
    try {
      return await inner.withCall(workspaceId, signal, async (call) => {
        const t = await resolveTarget(call.deps, ROOT_ID, path, "read");
        if (!sameSegments(t)) return null;
        const o = await openContained(call.deps, t, "read");
        try {
          if (o.stat.kind !== "file" || o.stat.size > inner.max || t.before?.id !== o.stat.id) return null;
          if (signal.aborted) return null;
          const bytes = await o.file.read(o.stat.size + 1);
          if (signal.aborted) return null;
          const last = await o.file.stat();
          if (bytes.length !== last.size || last.size !== o.stat.size || last.mtime !== o.stat.mtime || last.id !== o.stat.id) return null;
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
const fdOf = (base: string | undefined): number | undefined => {
  const m = base === undefined ? null : /^\/proc\/self\/fd\/(\d+)$/.exec(base);
  return m === null ? undefined : Number(m[1]);
};

/**
 * Removes the anchored replace's temporary files a crash left next to one operation's files: only in the directories of
 * THAT operation's journal paths (at most 200), each opened through the anchor with no link followed and on the root's
 * own mount (the same device AND the same mount id, so neither another file system nor a bind mount of the same one is
 * entered), examining at most `MAX_SWEEP_SCAN` entries each. A file is removed only when its name is exactly the
 * temporary pattern, it is a regular file with one link, owned by the daemon, within the per-file bound, and older than
 * the grace. Returns how many were removed (the settle's outcome row counts them; no path is recorded). The caller holds
 * the project mutex and calls it only for an operation that is settled or ended, never a running one.
 * Residuals (RR-103): a leftover past the first `MAX_SWEEP_SCAN` entries of its directory is not swept; between the
 * check of an entry and its removal (both by name through the directory's handle) a same-user process could put another
 * file at that name, which is then removed instead.
 */
export async function sweepIn(inner: DiscardInner, workspaceId: string, paths: readonly string[], signal: AbortSignal, graceMs = SWEEP_GRACE_MS, report?: (left: number) => void): Promise<number> {
  if (!Number.isSafeInteger(graceMs) || graceMs < 0 || graceMs > SWEEP_GRACE_MS) throw new TypeError("a sweep grace is 0 to 60 s");
  const parents = [...new Set(paths.map(parentDir))].slice(0, MAX_SWEEP_PARENTS);
  return inner.withCall(workspaceId, signal, async (call) => {
    const rootDev = devOf(call.deps.anchor?.id ?? "");
    const rootFd = call.deps.anchor?.fd;
    const rootMount = rootFd === undefined ? undefined : await inner.mountId(rootFd);
    const unlink = call.deps.fs.unlink?.bind(call.deps.fs);
    if (unlink === undefined || rootDev === "" || rootMount === undefined) return 0;
    let removed = 0;
    let left = 0;
    for (const dir of parents) {
      if (signal.aborted) break;
      try {
        const t = await resolveTarget(call.deps, ROOT_ID, dir, "dir");
        if (!sameSegments(t)) continue;
        const open = await openContainedDir(call.deps, t);
        try {
          const base = open.dir.childBase();
          const fd = fdOf(base);
          if (base === undefined || fd === undefined || devOf(open.stat.id) !== rootDev || (await inner.mountId(fd)) !== rootMount) continue;
          let examined = 0;
          const found: Buffer[] = [];
          for await (const { raw } of open.dir.names()) {
            if (++examined > MAX_SWEEP_SCAN) break;
            if (TEMP_NAME.test(raw.toString("latin1"))) found.push(raw);
          }
          for (const raw of found) {
            if (signal.aborted) break; // checked per entry: a sweep cut off stops at the next one
            const st = await open.dir.lstatChild(raw).catch(() => undefined);
            if (st === undefined || st.kind !== "file" || st.nlink !== 1 || st.uid !== inner.ids().uid || st.size > inner.max) continue;
            const ageMs = inner.now() - Number(BigInt(st.mtime) / 1_000_000n);
            if (!(ageMs >= graceMs)) continue;
            await unlink(`${base}/${raw.toString("latin1")}`).then(() => void removed++, () => void left++);
          }
        } finally {
          await open.dir.close().catch(() => undefined);
        }
      } catch {
        // a directory that cannot be opened safely is skipped, never forced
      }
    }
    try {
      if (left > 0) report?.(left);
    } catch {
      // a failing report never changes what was swept
    }
    return removed;
  });
}
