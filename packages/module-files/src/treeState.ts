// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The tree's state and its calls (OS-14a), apart from React so its order rules are tested with replies settled by hand:
//
// - Each folder shown is one generation: a page that answers after the folder changed (or the view closed) is dropped,
//   and its call is cancelled (the per-call signal: one cancel reaches the daemon and frees the slot).
// - Only the latest file asked for is shown: an earlier read is cancelled, and dropped if it answers anyway; a sensitive
//   file or a new folder also cancels any read in flight.
// - One next-page call at a time; a refused listing can be asked again (`retry`); a folder keeps at most
//   AXIS_FILES_MAX_ENTRIES entries (then a closed note and no next page).
// - Where the view is (the folders' display names) and which file is shown (its display name) are the core's cleaned text.
// - A disposed controller stays dead: it sends nothing and takes no answer.
// - An entry's `name` is only sent back, in the next path (actionOf); a symlink, a special file or an unnamed entry is never
//   opened; a sensitive file is the closed state with no read; the read sends the target and the path only.
import { failureText } from "./text.js";

export interface Entry {
  readonly name: string | null;
  readonly displayName: string;
  readonly kind: "file" | "dir" | "symlink" | "other";
  readonly size?: number;
  readonly escapes?: boolean;
  readonly sensitive: boolean;
}
interface Page {
  readonly entries: readonly Entry[];
  readonly nextCursor?: string;
}
export type Read = { readonly kind: "text"; readonly text: string; readonly size: number; readonly complete: boolean; readonly suspicious: boolean } | { readonly kind: "binary"; readonly size: number };

/** A folder's listing: loading, refused (its sentence), or entries with an optional next page and its own state. */
export type Listing =
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly text: string }
  | { readonly kind: "ready"; readonly entries: readonly Entry[]; readonly nextCursor?: string; readonly capped?: true; readonly more: "idle" | "loading" | { readonly failed: string } };
/** What the file pane shows. */
export type Shown =
  | { readonly kind: "none" }
  | { readonly kind: "loading" }
  | { readonly kind: "text"; readonly text: string; readonly suspicious: boolean }
  | { readonly kind: "notShown"; readonly size: number }
  | { readonly kind: "sensitive" }
  | { readonly kind: "failed"; readonly text: string };

export interface TreeState {
  readonly path: string;
  /** The display names of the folders from the root to here (cleaned text; never sent). */
  readonly trail: readonly string[];
  readonly listing: Listing;
  readonly shown: Shown;
  /** The display name of the file the pane is about, when there is one. */
  readonly file?: string;
}

/** The most entries a folder keeps (ten full pages): past it, a closed note and no next page. */
export const AXIS_FILES_MAX_ENTRIES = 5000;
const EMPTY: TreeState = { path: "", trail: [], listing: { kind: "loading" }, shown: { kind: "none" } };

/** A child path: the parent's path and an entry's name (never its display name). */
export const childPath = (parent: string, name: string): string => (parent === "" ? name : `${parent}/${name}`);

/** What a file's read shows: its text when the service sent all of it, else "Not shown here" with its size. */
export function shownOf(read: Read): Shown {
  return read.kind === "text" && read.complete ? { kind: "text", text: read.text, suspicious: read.suspicious } : { kind: "notShown", size: read.size };
}

/**
 * What opening an entry does: a folder is entered and a file the service named is read, by the path its name makes; a
 * sensitive file is the closed state with no read; a symlink, a special file and an unnamed entry do nothing (a link is
 * never followed).
 */
export type Action = { readonly kind: "enter"; readonly path: string } | { readonly kind: "read"; readonly path: string } | { readonly kind: "sensitive" } | { readonly kind: "none" };
export function actionOf(entry: Entry, parent: string): Action {
  if (entry.name === null || entry.kind === "symlink" || entry.kind === "other") return { kind: "none" };
  if (entry.kind === "dir") return { kind: "enter", path: childPath(parent, entry.name) };
  return entry.sensitive ? { kind: "sensitive" } : { kind: "read", path: childPath(parent, entry.name) };
}

/** The parent of a path, or undefined at the root. */
export const parentOf = (path: string): string | undefined => (path === "" ? undefined : path.split("/").slice(0, -1).join("/"));

/**
 * The tree's two daemon calls, made by the view from its context (tree.tsx `treeCalls`): the controller holds no context,
 * only these functions, so the context never sits in a field (the typed module rule keeps it a parameter).
 */
export interface TreeCalls {
  list(params: { readonly target: { readonly workspaceId: string }; readonly path: string; readonly cursor?: string }, signal: AbortSignal): Promise<unknown>;
  read(params: { readonly target: { readonly workspaceId: string }; readonly path: string }, signal: AbortSignal): Promise<unknown>;
}

export class TreeController {
  private gen = 0;
  private lastRead = 0;
  private disposed = false;
  private current: TreeState = EMPTY;
  /** The shown folder's listing and pages, and the shown file's read: aborted when they are no longer wanted. */
  private folder = new AbortController();
  private reading = new AbortController();

  constructor(
    private readonly calls: TreeCalls,
    private readonly workspaceId: string,
    private readonly onState: (state: TreeState) => void,
    private readonly maxEntries: number = AXIS_FILES_MAX_ENTRIES,
  ) {}

  get state(): TreeState {
    return this.current;
  }

  private set(next: TreeState): void {
    if (this.disposed) return;
    this.current = next;
    this.onState(next);
  }

  /** Shows the folder `path` (a new generation), named by `trail`: its first page, and no file. */
  go(path: string, trail: readonly string[] = []): void {
    if (this.disposed) return;
    const mine = ++this.gen;
    this.lastRead++;
    this.folder.abort();
    this.reading.abort();
    this.folder = new AbortController();
    this.set({ path, trail, listing: { kind: "loading" }, shown: { kind: "none" } });
    this.calls.list({ target: { workspaceId: this.workspaceId }, path }, this.folder.signal).then(
      (page) => this.gen === mine && this.set({ ...this.current, listing: this.ready((page as Page).entries, page as Page) }),
      (error: unknown) => this.gen === mine && this.set({ ...this.current, listing: { kind: "failed", text: failureText(error) } }),
    );
  }

  /** Asks for the folder again (after a refused listing). */
  retry(): void {
    this.go(this.current.path, this.current.trail);
  }

  /** The parent folder, or nothing at the root. */
  up(): void {
    const parent = parentOf(this.current.path);
    if (parent !== undefined) this.go(parent, this.current.trail.slice(0, -1));
  }

  /** The next page, when there is one and none is loading. */
  more(): void {
    const l = this.current.listing;
    if (this.disposed || l.kind !== "ready" || l.nextCursor === undefined || l.more === "loading") return;
    const mine = this.gen;
    this.set({ ...this.current, listing: { ...l, more: "loading" } });
    this.calls.list({ target: { workspaceId: this.workspaceId }, path: this.current.path, cursor: l.nextCursor }, this.folder.signal).then(
      (page) => {
        const now = this.current.listing;
        if (this.gen === mine && now.kind === "ready") this.set({ ...this.current, listing: this.ready([...now.entries, ...(page as Page).entries], page as Page) });
      },
      (error: unknown) => {
        const now = this.current.listing;
        if (this.gen === mine && now.kind === "ready") this.set({ ...this.current, listing: { ...now, more: { failed: failureText(error) } } });
      },
    );
  }

  open(entry: Entry): void {
    const action = actionOf(entry, this.current.path);
    if (this.disposed || action.kind === "none") return;
    if (action.kind === "enter") {
      this.go(action.path, [...this.current.trail, entry.displayName]);
      return;
    }
    const seq = ++this.lastRead;
    this.reading.abort();
    this.reading = new AbortController();
    if (action.kind === "sensitive") {
      this.set({ ...this.current, shown: { kind: "sensitive" }, file: entry.displayName });
      return;
    }
    const latest = () => this.lastRead === seq;
    this.set({ ...this.current, shown: { kind: "loading" }, file: entry.displayName });
    this.calls.read({ target: { workspaceId: this.workspaceId }, path: action.path }, this.reading.signal).then(
      (read) => latest() && this.set({ ...this.current, shown: shownOf(read as Read) }),
      (error: unknown) => latest() && this.set({ ...this.current, shown: { kind: "failed", text: failureText(error) } }),
    );
  }

  /** The view closed: every call still in flight is cancelled, and nothing more is sent or taken. */
  dispose(): void {
    this.disposed = true;
    this.folder.abort();
    this.reading.abort();
    this.gen++;
    this.lastRead++;
  }

  /** A folder's listing from its entries so far: at most `maxEntries`, then capped with no next page. */
  private ready(entries: readonly Entry[], page: Page): Listing {
    if (entries.length >= this.maxEntries && (entries.length > this.maxEntries || page.nextCursor !== undefined)) {
      return { kind: "ready", entries: entries.slice(0, this.maxEntries), capped: true, more: "idle" };
    }
    return { kind: "ready", entries, ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }), more: "idle" };
  }
}
