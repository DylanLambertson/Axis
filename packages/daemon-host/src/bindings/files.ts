// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a (docs/design/files-contract.md): the files service. One call: charge a slot to the target's project, admit the root
// by its recorded identity, resolve and read through the broker on the anchored root with every handle owned by the call,
// recheck the identity after the last read, and only then return what was read. Settlement runs on every exit.
import {
  matchProtected,
  nodeBrokerFs,
  openContained,
  openContainedDir,
  resolveTarget,
  type BrokerFs,
  type ContainDeps,
  type FileStat,
  type ResolvedTarget,
} from "@axis/broker";
import { filesPathSchema, MAX_FILES_DISPLAY_NAME, MAX_FILES_KEY_BYTES, MAX_FILES_PAGE, MAX_FILES_TEXT_BYTES, toDisplayPath, type FilesEntry } from "@axis/protocol";
import type { PortContext } from "../ports/common.js";
import { FilesRefusal, type FilesListResult, type FilesReadResult, type FilesService, type FilesStatResult, type FilesTarget, type RevealHook } from "../ports/files.js";
import { Admission, admitCheckout, admitWorkspace, type AdmissionJournal, type FilesCallLimit } from "./files-admission.js";
import { admittedFs } from "./files-fs.js";
import {
  contentDigestOf,
  cursorBinding,
  cursorIncarnation,
  decodeCursor,
  decodeText,
  encodeCursor,
  isExecutable,
  isSuspicious,
  matchSensitive,
  toFilesRefusal,
  versionOf,
} from "./files-wire.js";

/** Raw entries one listing may enumerate before it refuses `too_large` (section 3.7). */
export const MAX_FILES_LIST_ENTRIES = 20_000;
/** Child `lstat` calls one listing runs at once. */
export const LIST_STAT_CONCURRENCY = 8;
/** The fixed internal id of the per-call registry's one root (section 2). */
const ROOT_ID = "files";

export interface FilesBindingDeps {
  readonly journal: AdmissionJournal;
  readonly limit: FilesCallLimit;
  readonly platform: NodeJS.Platform;
  readonly uid: number | undefined;
  /** The host's extra protected paths (WT-3), as `diff` uses them. */
  readonly extraProtected?: readonly (readonly string[])[];
  /** Tests wrap it to interleave a swap; production uses the broker's own. */
  readonly fs?: BrokerFs;
  /** Tests: told of each call's settlement (a hung lookup can keep it open after the reply). */
  readonly onSettle?: (settled: Promise<void>, adm: Admission) => void;
}

interface Call {
  readonly deps: ContainDeps;
  readonly signal: AbortSignal;
}

const refuse = (code: FilesRefusal["code"], reason?: FilesRefusal["reason"]): never => {
  throw new FilesRefusal(code, reason);
};
const cancelled = (signal: AbortSignal): void => {
  if (signal.aborted) refuse("E_CANCELLED");
};

/** The rule labels of a path, requested or real (WT-3, the same matcher as `diff`); `.git` is never a label here. */
function protectedRules(segs: readonly (readonly string[])[], extra: FilesBindingDeps["extraProtected"]): string[] {
  const labels = new Set<string>();
  for (const s of segs) {
    const m = matchProtected(s, extra, "linux");
    if (m !== undefined && !m.gitDir) labels.add(m.label);
  }
  return [...labels].slice(0, 4).map((l) => toDisplayPath(l, 64));
}
const sensitiveOf = (t: ResolvedTarget, tail: readonly string[] = []): string | undefined =>
  matchSensitive([...t.segments, ...tail]) ?? matchSensitive([...t.realSegments, ...tail]);
const isGitDir = (t: ResolvedTarget): boolean => t.protected?.gitDir === true;

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export function createFilesService(deps: FilesBindingDeps): FilesService {
  const fs = deps.fs ?? nodeBrokerFs;
  const extra = deps.extraProtected ?? [];

  /** One call, end to end: the slot, admission, the work, the recheck after the last read, and settlement on every exit. */
  async function withCall<T>(target: FilesTarget, ctx: PortContext, work: (call: Call) => Promise<T>): Promise<T> {
    cancelled(ctx.signal);
    const projectId = "projectId" in target ? target.projectId : deps.journal.getWorkspace(target.workspaceId)?.projectId;
    if (projectId === undefined) return refuse("E_NOT_FOUND", "not_found");
    let adm: Admission;
    try {
      adm = new Admission(deps.limit, projectId);
    } catch (e) {
      throw toFilesRefusal(e);
    }
    try {
      const a = { journal: deps.journal, platform: deps.platform, uid: deps.uid, signal: ctx.signal };
      const got = "projectId" in target ? await admitCheckout(a, projectId, adm) : await admitWorkspace(a, target.workspaceId, adm);
      const registry = { get: (id: string) => (id === ROOT_ID ? { id: ROOT_ID, root: got.root, gitDir: "" } : undefined), repositoryRoots: () => [] };
      const result = await work({ deps: { registry, fs: admittedFs(adm, fs), platform: "linux", anchor: got.anchor, extraProtected: extra }, signal: ctx.signal });
      cancelled(ctx.signal);
      // After the last read and before anything read is returned: the same identity, through the same descriptors.
      await got.recheck();
      return result;
    } catch (e) {
      if (ctx.signal.aborted) return refuse("E_CANCELLED");
      throw toFilesRefusal(e);
    } finally {
      const settled = adm.settle();
      deps.onSettle?.(settled, adm);
      // The reply waits for settlement only when nothing is stuck: a hung lookup keeps its slot, never the reply.
      if (adm.pending === 0) await settled;
    }
  }

  const resolve = (call: Call, path: string, mode: "dir" | "inspect"): Promise<ResolvedTarget> =>
    resolveTarget(call.deps, ROOT_ID, path === "" ? "." : path, path === "" ? "dir" : mode);

  async function list(target: FilesTarget, path: string, cursorText: string | undefined, ctx: PortContext): Promise<FilesListResult> {
    const kind = "projectId" in target ? "project" : "workspace";
    const binding = cursorBinding(kind, "projectId" in target ? target.projectId : target.workspaceId, path);
    const cursor = cursorText === undefined ? undefined : decodeCursor(cursorText);
    if (cursorText !== undefined && (cursor === undefined || cursor.binding !== binding)) return refuse("E_INVALID_ARGUMENT", "bad_cursor");
    return withCall(target, ctx, async (call) => {
      const t = await resolve(call, path, "inspect");
      if (isGitDir(t)) return refuse("E_CONFLICT", "git_dir");
      if (path !== "" && t.before?.kind !== "dir") return refuse("E_INVALID_ARGUMENT", "not_a_directory");
      const open = await openContainedDir(call.deps, t);
      let page: Array<{ readonly raw: Buffer; readonly st: FileStat | undefined }>;
      let more = false;
      const incarnation = cursorIncarnation(open.stat.id);
      try {
        if (cursor !== undefined && cursor.incarnation !== incarnation) return refuse("E_CONFLICT", "changed");
        const names: Buffer[] = [];
        for await (const { raw } of open.dir.names()) {
          cancelled(call.signal);
          if (names.length >= MAX_FILES_LIST_ENTRIES) return refuse("E_INVALID_ARGUMENT", "too_large");
          if (raw.length > MAX_FILES_KEY_BYTES) return refuse("E_INVALID_ARGUMENT", "name_too_long");
          names.push(raw);
        }
        names.sort(Buffer.compare);
        const after = cursor?.key;
        const shown = names.filter((n) => (after === undefined || Buffer.compare(n, after) > 0) && !matchProtected([n.toString("utf8")], [], "linux")?.gitDir);
        more = shown.length > MAX_FILES_PAGE;
        const raws = shown.slice(0, MAX_FILES_PAGE);
        page = await mapLimit(raws, LIST_STAT_CONCURRENCY, async (raw) => ({ raw, st: await open.dir.lstatChild(raw).catch(() => undefined) }));
      } finally {
        // The listing's two handles go back before any link is classified or the identity rechecked (the peak of 3.8).
        await open.dir.close();
      }
      const entries: FilesEntry[] = [];
      for (const { raw, st } of page) {
        cancelled(call.signal);
        entries.push(await entryOf(call, t, path, raw, st));
      }
      const last = page[page.length - 1];
      return more && last !== undefined ? { entries, nextCursor: encodeCursor(binding, incarnation, last.raw) } : { entries };
    });
  }

  async function entryOf(call: Call, dir: ResolvedTarget, path: string, raw: Buffer, st: FileStat | undefined): Promise<FilesEntry> {
    const exact = decodeText(raw, false);
    const shownName = exact ?? new TextDecoder("utf-8").decode(raw);
    const joined = path === "" ? shownName : `${path}/${shownName}`;
    // Listed through a linked directory, a child's requested path crosses a link, which stat and read never follow: it is
    // shown but not addressable, and its link, if any, is classified by the real path.
    const throughLink = dir.segments.join("/") !== dir.realSegments.join("/");
    const real = [...dir.realSegments, shownName].join("/");
    const name = !throughLink && exact !== undefined && !exact.includes("/") && filesPathSchema.safeParse(joined).success ? exact : null;
    const kind = st === undefined ? "other" : st.kind;
    const rules = protectedRules([[...dir.segments, shownName], [...dir.realSegments, shownName]], extra);
    const entry: FilesEntry = {
      name,
      displayName: toDisplayPath(shownName, MAX_FILES_DISPLAY_NAME),
      addressable: name !== null,
      kind,
      sensitive: sensitiveOf(dir, [shownName]) !== undefined,
      protectedPath: rules.length > 0,
      protectedRules: rules,
    };
    if (kind === "file" && st !== undefined) return { ...entry, size: st.size, executable: isExecutable(st) };
    if (kind !== "symlink") return entry;
    // A link's escape comes from its text, re-walked from the anchor: any refusal or a dangling target escapes. A link to a
    // sensitive file is flagged as read would treat it.
    if (exact === undefined || !filesPathSchema.safeParse(real).success) return { ...entry, escapes: true };
    const to = await resolve(call, real, "inspect").catch(() => undefined);
    return { ...entry, escapes: to === undefined, sensitive: entry.sensitive || (to !== undefined && sensitiveOf(to) !== undefined) };
  }

  async function stat(target: FilesTarget, path: string, ctx: PortContext): Promise<FilesStatResult> {
    return withCall(target, ctx, async (call) => {
      const t = await resolve(call, path, "inspect");
      if (isGitDir(t)) return refuse("E_CONFLICT", "git_dir");
      const before = t.before as FileStat;
      let st: FileStat = before;
      if (before.kind === "file") {
        const f = await openContained(call.deps, t, "read");
        try {
          st = await f.file.stat();
        } finally {
          await f.file.close();
        }
      } else if (before.kind === "dir") {
        const d = await openContainedDir(call.deps, t);
        try {
          st = await d.dir.stat();
        } finally {
          await d.dir.close();
        }
      }
      const rules = protectedRules([t.segments, t.realSegments], extra);
      return {
        kind: st.kind,
        size: st.size,
        executable: isExecutable(st),
        version: versionOf(st),
        sensitive: sensitiveOf(t) !== undefined,
        protectedPath: rules.length > 0,
        protectedRules: rules,
      };
    });
  }

  async function read(target: FilesTarget, path: string, reveal: boolean, onReveal: RevealHook, ctx: PortContext): Promise<FilesReadResult> {
    let rule: string | undefined;
    const result = await withCall(target, ctx, async (call): Promise<FilesReadResult> => {
      const t = await resolve(call, path, "inspect");
      if (isGitDir(t)) return refuse("E_CONFLICT", "git_dir");
      if (t.before?.kind !== "file") return refuse("E_INVALID_ARGUMENT", "not_regular");
      rule = sensitiveOf(t);
      if (rule !== undefined && !reveal) return refuse("E_CONFLICT", "sensitive");
      const f = await openContained(call.deps, t, "read");
      try {
        // The opened file is the resolved target itself (the broker opens `t.realSegments`), so the sensitive rule above
        // already covers both the requested and the real names of what is read.
        for (let attempt = 0; ; attempt++) {
          const st = await f.file.stat();
          const bytes = await f.file.read(MAX_FILES_TEXT_BYTES + 1);
          const end = await f.file.stat();
          if (versionOf(st) !== versionOf(end)) {
            if (attempt === 0) continue;
            return refuse("E_CONFLICT", "changed");
          }
          const cut = bytes.length > MAX_FILES_TEXT_BYTES;
          const part = cut ? bytes.subarray(0, MAX_FILES_TEXT_BYTES) : bytes;
          const text = decodeText(part, cut);
          const version = versionOf(st);
          if (text === undefined) return { kind: "binary", size: st.size, version };
          const base = { kind: "text" as const, text, size: st.size, suspicious: isSuspicious(text), version };
          return cut ? { ...base, complete: false } : { ...base, complete: true, contentDigest: contentDigestOf(part) };
        }
      } finally {
        await f.file.close();
      }
    });
    // A revealed sensitive file: the audit row is written after the recheck and BEFORE any byte is returned.
    if (rule !== undefined) {
      try {
        onReveal(rule);
      } catch {
        return refuse("E_INTERNAL");
      }
    }
    return result;
  }

  return { list, stat, read };
}
