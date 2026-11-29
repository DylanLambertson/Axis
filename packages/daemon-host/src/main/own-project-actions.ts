// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { INVISIBLE_RANGES, rangesToClass, toDisplayPath } from "@axis/protocol";
import type { InboundMessage, OutboundMessage } from "../control/messages.js";
import type { ChoiceRequest, NativeRefusal } from "./native-queue.js";

/**
 * The own shell's project actions (OS-3b, docs/design/own-shell-project-actions.md §2 to §4). Electron-free: main passes the
 * folder picker, the focus check, its realpath, the dialog drawing and the shared native queue. The Code OSS overlay keeps
 * `project-actions.ts` and its window-folder source; nothing here reads a Workspace Trust model.
 *
 * - The renderer names an action, or `open` with a project id, and never a path. Main resolves the window from the IPC sender.
 * - The window's binding `{ projectId }` lives here, in memory only: set by `add` after a register (or `opened` for a folder
 *   already registered) and by `open` once the daemon confirmed the id. It grants nothing and is never signed.
 * - Every dialog carries the window's LIFE (bumped at a lifetime end and at each rebind): a result that returns after it changed
 *   is dropped, and the action answers `cancelled`. The one exception: a register that already succeeded answers truthfully.
 * - Each pending request accepts only the answer type its own request produces (an inspect never settles on `projects.described`).
 * - Cooldowns are per window and per action, whatever project id is named, so cycling ids does not dodge them.
 */
// Self-contained: main's bundle never reaches the Code OSS overlay's project-actions.ts (its Workspace Trust and folder source).
// The limits are the registration note's §4.1, as there; the outcomes are its closed set plus the own shell's four (§2).
export const OWN_PROJECT_ACTIONS = ["add", "trust", "untrust", "status", "open"] as const;
export const OWN_PROJECT_OUTCOMES = ["added", "added_read_only", "trusted", "untrusted", "cancelled", "expired", "no_folder", "not_a_repository", "refused", "busy", "unavailable", "status_trusted", "status_read_only", "status_not_registered", "opened", "not_found", "nested_project", "excluded_root"] as const;
export const ACTIONS_PER_MINUTE = 6;
export const STATUS_PER_MINUTE = 20;
export const COOLDOWN_MS = 60_000;
export const PROJECT_REQUEST_TIMEOUT_MS = 15_000;

/** A choice dialog as main shows it: Cancel is index 0, the default and the cancel id. */
export interface ProjectDialog {
  readonly message: string;
  readonly detail: string;
  readonly buttons: readonly string[];
}
export type OwnProjectOutcome = (typeof OWN_PROJECT_OUTCOMES)[number];
/** At most this many windows with an action waiting (§2 step 3). */
export const MAX_WINDOWS_WAITING = 4;

const nonce = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const ownProjectActionSchema = z.union([
  z.strictObject({ nonce, action: z.enum(["add", "trust", "untrust", "status"]) }),
  z.strictObject({ nonce, action: z.literal("open"), projectId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/) }),
]);

export type OwnProjectActionResult =
  | { readonly nonce: string; readonly outcome: OwnProjectOutcome }
  | { readonly nonce: string; readonly outcome: "status_trusted" | "status_read_only"; readonly projectId: string };

type Sent = Extract<InboundMessage, { type: "projects.inspect" | "projects.register" | "projects.trust" | "projects.describe" }>;
type Answer = Extract<OutboundMessage, { type: "projects.inspected" | "projects.result" | "projects.described" }>;
type Inspected = Extract<Answer, { type: "projects.inspected"; ok: true }>;
type Described = Extract<Answer, { type: "projects.described"; ok: true }>;
const ANSWER_OF = { "projects.inspect": "projects.inspected", "projects.register": "projects.result", "projects.trust": "projects.result", "projects.describe": "projects.described" } as const;

export interface OwnProjectActionsOptions {
  readonly send: (message: Sent) => boolean;
  /** The shared native queue (`MainAnswers.choose`). */
  readonly choose: (choice: ChoiceRequest) => void;
  /** Main's folder picker, modal on the window: the chosen folder, or undefined for Cancel. It cannot be aborted. */
  readonly pick: (codeWindowId: number) => Promise<string | undefined>;
  /** The window has the focus now (the picker opens only for it). */
  readonly focused: (codeWindowId: number) => boolean;
  /** Main's own realpath of the chosen folder. */
  readonly realpath: (path: string) => Promise<string>;
  /** Draw one choice dialog modal on the window; the index pressed (Cancel is 0). */
  readonly show: (codeWindowId: number, dialog: ProjectDialog, signal: AbortSignal) => Promise<number>;
  readonly now: () => number;
  /** Closed events only: `window_rebound` with the running count, never an id or a path. */
  readonly onEvent?: (event: "window_rebound", count: number) => void;
  readonly requestTimeoutMs?: number;
}

export interface OwnProjectActions {
  act(codeWindowId: number, payload: unknown): Promise<OwnProjectActionResult | undefined>;
  /** The window's lifetime ended (a reload, a dead renderer): its binding goes and every open result is dropped. */
  windowEnded(codeWindowId: number): void;
  /** The window closed: everything it held goes. */
  windowClosed(codeWindowId: number): void;
  /** A project answer from the host; true when it settled one of ours. */
  answer(message: OutboundMessage): boolean;
  /** The window's bound project id (tests and main's own dialogs only). */
  bindingOf(codeWindowId: number): string | undefined;
  dispose(): void;
}

const INVISIBLE = new RegExp(`[${rangesToClass(INVISIBLE_RANGES)}]`, "u");
/** The space separators other than U+0020, and NEL (explicit, like the display tables: never an engine's property class). */
const OTHER_SPACE = new RegExp(`[${rangesToClass([0x85, 0xa0, 0x1680, [0x2000, 0x200a], 0x202f, 0x205f, 0x3000])}]`, "u");

/**
 * Another process's words (a path, a name, a remote) as a dialog shows them: two different strings never look alike. Shortened
 * first, keeping the tail, with controls, format characters (zero-width, bidi) and separators escaped (`toDisplayPath`); then
 * escaped VISIBLY as `\u{..}`, never removed or collapsed: the invisible fillers, every space that is not U+0020, a space after a
 * space or at either end, and the double quote (so it cannot close the quote main puts around it). No sanitiser runs after it.
 */
export function visibleText(t: unknown, max: number): string {
  const s = toDisplayPath(typeof t === "string" ? t : "", max);
  const chars = Array.from(s);
  return chars
    .map((ch, k) => {
      const space = ch === " " && (k === 0 || k === chars.length - 1 || chars[k - 1] === " ");
      return ch === '"' || space || INVISIBLE.test(ch) || OTHER_SPACE.test(ch) ? `\\u{${(ch.codePointAt(0) as number).toString(16)}}` : ch;
    })
    .join("");
}
const quoted = (t: unknown): string => `"${visibleText(t, 160)}"`;
const remoteLine = (i: Inspected): string => {
  if (!i.remoteKnown) return "Remote: unknown";
  if (i.remote === null) return "Remote: none";
  const more = i.remotes > 1 ? ` (and ${i.remotes - 1} more)` : "";
  return `Remote (as configured in the repository, not verified): name ${quoted(i.remote.name)}, URL ${quoted(i.remote.url)}${more}`;
};
/** What trust grants, by tier: tier-2 work runs without asking again; a tier-4 action still asks for its own confirmation. */
const SENTENCE = "Trusting lets runs, commits and worktree changes happen in its workspaces without asking again. Pushes and task starts still ask you to confirm each one. Only trust code you know.";

/** §4 step 4. Buttons: Cancel (0) · Add read-only (1) · Add and trust to run (2). */
export function ownAddDialog(folder: string, i: Inspected): ProjectDialog {
  return { message: "Add this repository to Axis?", detail: [`Folder: ${visibleText(folder, 180)}`, remoteLine(i), SENTENCE].join("\n"), buttons: ["Cancel", "Add read-only", "Add and trust to run"] };
}

/** §4 trust step 3: the daemon's name and path (labelled), the remote, main's sentence. Cancel (0) · Trust to run (1). */
export function ownTrustDialog(d: Described, i: Inspected): ProjectDialog {
  return {
    message: "Trust this repository to run?",
    detail: [`Project (as Axis recorded it): ${quoted(d.name)}`, `Folder: ${visibleText(d.path, 180)}`, remoteLine(i), SENTENCE].join("\n"),
    buttons: ["Cancel", "Trust to run"],
  };
}

/** The add dialog's button to `trusted`: 1 is read-only, 2 is trusted, anything else is no register. */
export const addChoice = (index: number): boolean | undefined => (index === 1 ? false : index === 2 ? true : undefined);

export function createOwnProjectActions(o: OwnProjectActionsOptions): OwnProjectActions {
  const pending = new Map<string, { expect: Answer["type"]; settle: (a: Answer | undefined) => void }>();
  const bindings = new Map<number, string>();
  const life = new Map<number, number>();
  const busy = new Set<number>();
  const statusBusy = new Set<number>();
  const recent = new Map<number, number[]>();
  const statusRecent = new Map<number, number[]>();
  const cooldown = new Map<number, Map<string, number>>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let disposed = false;
  let seq = 0;
  let rebinds = 0;

  const lifeOf = (id: number): number => life.get(id) ?? 0;
  const bump = (id: number): void => void life.set(id, lifeOf(id) + 1);
  const bind = (id: number, projectId: string): void => {
    if (bindings.get(id) === projectId) return;
    bindings.set(id, projectId);
    bump(id);
    try {
      o.onEvent?.("window_rebound", ++rebinds);
    } catch {
      // an observer changes nothing
    }
  };

  const request = <T extends Sent["type"]>(body: Omit<Extract<Sent, { type: T }>, "requestId">): Promise<Answer | undefined> =>
    new Promise((resolve) => {
      const requestId = `pa-${++seq}-${randomBytes(6).toString("hex")}`;
      const timer = setTimeout(() => settle(undefined), o.requestTimeoutMs ?? PROJECT_REQUEST_TIMEOUT_MS);
      timers.add(timer);
      const settle = (a: Answer | undefined): void => {
        clearTimeout(timer);
        timers.delete(timer);
        pending.delete(requestId);
        resolve(a);
      };
      pending.set(requestId, { expect: ANSWER_OF[body.type as Sent["type"]], settle });
      if (disposed || !o.send({ ...body, requestId } as unknown as Sent)) settle(undefined);
    });

  const cooling = (id: number, action: string): boolean => {
    const until = cooldown.get(id)?.get(action);
    if (until === undefined) return false;
    if (o.now() < until) return true;
    cooldown.get(id)?.delete(action);
    return false;
  };
  const coolDown = (id: number, action: string): void => {
    const m = cooldown.get(id) ?? new Map<string, number>();
    m.set(action, o.now() + COOLDOWN_MS);
    cooldown.set(id, m);
  };
  const take = (bucket: Map<number, number[]>, id: number, limit: number): boolean => {
    const now = o.now();
    const times = (bucket.get(id) ?? []).filter((t) => now - t < 60_000);
    if (times.length >= limit) return false;
    times.push(now);
    bucket.set(id, times);
    return true;
  };

  const choose = (id: number, show: (w: number, signal: AbortSignal) => Promise<number>, unbounded = false): Promise<{ index: number } | { refused: NativeRefusal }> =>
    new Promise((resolve) => o.choose({ codeWindowId: id, show, done: resolve, ...(unbounded ? { unbounded: true as const } : {}) }));
  const failed = (r: { refused: NativeRefusal }): OwnProjectOutcome => (r.refused === "queue_full" ? "busy" : r.refused === "no_window" ? "cancelled" : r.refused === "expired" ? "expired" : "unavailable");

  const refusal = (a: { code: string; reason?: string | undefined }): OwnProjectOutcome => {
    if (a.reason === "not_a_repository" || a.reason === "nested_project" || a.reason === "excluded_root") return a.reason;
    return a.code === "E_UNAVAILABLE" || a.code === "E_BACKPRESSURE" ? "unavailable" : "refused";
  };
  const inspect = async (path: string): Promise<Inspected | OwnProjectOutcome> => {
    const a = await request<"projects.inspect">({ type: "projects.inspect", path });
    if (a?.type !== "projects.inspected") return "unavailable";
    return a.ok ? a : refusal(a);
  };
  const describe = async (projectId: string): Promise<Described | OwnProjectOutcome> => {
    const a = await request<"projects.describe">({ type: "projects.describe", projectId });
    if (a?.type !== "projects.described") return "unavailable";
    if (a.ok) return a;
    return a.code === "E_NOT_FOUND" ? "not_found" : "unavailable";
  };
  const result = (a: Answer | undefined): { ok: true; projectId: string } | OwnProjectOutcome =>
    a?.type !== "projects.result" ? "unavailable" : a.ok ? { ok: true, projectId: a.projectId } : refusal(a);

  async function add(id: number): Promise<OwnProjectOutcome> {
    if (!o.focused(id) || cooling(id, "add")) return "busy";
    const at = lifeOf(id);
    let picked: string | undefined;
    let unfocused = false;
    // Focus again when the picker is about to be drawn: it may have waited in the queue behind an approval.
    const show = async (w: number): Promise<number> => {
      if (!o.focused(w)) return (unfocused = true), 0;
      picked = await o.pick(w);
      return picked === undefined ? 0 : 1;
    };
    const r = await choose(id, show, true);
    if (lifeOf(id) !== at) return "cancelled"; // returned after a lifetime end or a rebind: dropped
    if ("refused" in r) return failed(r);
    if (unfocused) return "busy"; // nothing was drawn: no cooldown
    if (r.index !== 1 || picked === undefined) {
      coolDown(id, "add");
      return "cancelled";
    }
    let folder: string;
    try {
      folder = await o.realpath(picked);
    } catch {
      return "not_a_repository";
    }
    const i = await inspect(folder);
    if (lifeOf(id) !== at) return "cancelled";
    if (typeof i === "string") return i;
    if (i.registered !== undefined) {
      bind(id, i.registered.projectId);
      return "opened";
    }
    const c = await choose(id, (w, signal) => o.show(w, ownAddDialog(folder, i), signal));
    if (lifeOf(id) !== at) return "cancelled";
    if ("refused" in c) {
      if (c.refused === "expired") coolDown(id, "add");
      return failed(c);
    }
    const trusted = addChoice(c.index);
    if (trusted === undefined) {
      coolDown(id, "add");
      return "cancelled";
    }
    const done = result(await request<"projects.register">({ type: "projects.register", path: folder, commonDir: i.commonDir, gitDirId: i.gitDirId, trusted }));
    if (typeof done === "string") return done;
    // The register succeeded: bind only while the window's life is the one the dialog was asked in; the answer is truthful either way.
    if (lifeOf(id) === at) bind(id, done.projectId);
    return trusted ? "added" : "added_read_only";
  }

  async function open(id: number, projectId: string): Promise<OwnProjectOutcome> {
    const at = lifeOf(id);
    const d = await describe(projectId);
    if (typeof d === "string") return d;
    if (lifeOf(id) !== at) return "cancelled";
    bind(id, projectId);
    return "opened";
  }

  async function trust(id: number): Promise<OwnProjectOutcome> {
    const bound = bindings.get(id);
    if (bound === undefined) return "no_folder";
    if (cooling(id, "trust")) return "busy";
    const at = lifeOf(id);
    const d = await describe(bound);
    if (typeof d === "string") return d;
    if (d.trusted) return "trusted";
    // Inspect the path the DAEMON returned: it re-derives commonDir and gitDirId, and must name the very project bound.
    const i = await inspect(d.path);
    if (typeof i === "string") return i === "unavailable" ? i : "refused";
    if (i.registered?.projectId !== bound || lifeOf(id) !== at) return lifeOf(id) !== at ? "cancelled" : "refused";
    const c = await choose(id, (w, signal) => o.show(w, ownTrustDialog(d, i), signal));
    if (lifeOf(id) !== at) return "cancelled";
    if ("refused" in c) {
      if (c.refused === "expired") coolDown(id, "trust");
      return failed(c);
    }
    if (c.index !== 1) {
      coolDown(id, "trust");
      return "cancelled";
    }
    const done = result(await request<"projects.trust">({ type: "projects.trust", projectId: bound, path: d.path, commonDir: i.commonDir, gitDirId: i.gitDirId, trusted: true }));
    return typeof done === "string" ? done : "trusted";
  }

  async function untrust(id: number): Promise<OwnProjectOutcome> {
    const bound = bindings.get(id);
    if (bound === undefined) return "no_folder";
    const d = await describe(bound);
    if (typeof d === "string") return d;
    const done = result(await request<"projects.trust">({ type: "projects.trust", projectId: bound, path: d.path, trusted: false }));
    return typeof done === "string" ? done : "untrusted";
  }

  async function status(id: number): Promise<{ outcome: OwnProjectOutcome } | { outcome: "status_trusted" | "status_read_only"; projectId: string }> {
    const bound = bindings.get(id);
    if (bound === undefined) return { outcome: "no_folder" };
    const d = await describe(bound);
    if (d === "not_found") return { outcome: "status_not_registered" };
    if (typeof d === "string") return { outcome: d };
    return { outcome: d.trusted ? "status_trusted" : "status_read_only", projectId: bound };
  }

  return {
    async act(id, payload) {
      const parsed = ownProjectActionSchema.safeParse(payload);
      if (!parsed.success || disposed) return undefined;
      const req = parsed.data;
      if (req.action === "status") {
        if (statusBusy.has(id) || !take(statusRecent, id, STATUS_PER_MINUTE)) return { nonce: req.nonce, outcome: "busy" };
        statusBusy.add(id);
        try {
          return { nonce: req.nonce, ...(await status(id)) };
        } catch {
          return { nonce: req.nonce, outcome: "unavailable" };
        } finally {
          statusBusy.delete(id);
        }
      }
      if (busy.has(id) || busy.size >= MAX_WINDOWS_WAITING || !take(recent, id, ACTIONS_PER_MINUTE)) return { nonce: req.nonce, outcome: "busy" };
      busy.add(id);
      try {
        const outcome = req.action === "open" ? await open(id, req.projectId) : req.action === "add" ? await add(id) : req.action === "trust" ? await trust(id) : await untrust(id);
        return { nonce: req.nonce, outcome };
      } catch {
        return { nonce: req.nonce, outcome: "unavailable" };
      } finally {
        busy.delete(id);
      }
    },
    windowEnded(id) {
      bindings.delete(id);
      bump(id);
    },
    windowClosed(id) {
      bindings.delete(id);
      bump(id);
      busy.delete(id);
      statusBusy.delete(id);
      recent.delete(id);
      statusRecent.delete(id);
      cooldown.delete(id);
    },
    answer(message) {
      const p = "requestId" in message && typeof message.requestId === "string" ? pending.get(message.requestId) : undefined;
      if (p === undefined || p.expect !== message.type) return false;
      p.settle(message as Answer);
      return true;
    },
    bindingOf: (id) => bindings.get(id),
    dispose() {
      disposed = true;
      for (const p of [...pending.values()]) p.settle(undefined);
      for (const t of timers) clearTimeout(t);
      timers.clear();
    },
  };
}
