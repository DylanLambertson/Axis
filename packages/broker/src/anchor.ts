// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a (docs/design/files-contract.md sections 2 and 3.8): a worktree root pinned as an open directory descriptor.
import { posix } from "node:path";
import { denied } from "./errors.js";
import { splitNative } from "./lexical.js";

/**
 * An admitted root as an open directory descriptor, owned by the caller (the files admission in the host), never by the
 * broker. The broker only borrows it: it forms `/proc/self/fd/<fd>/...` paths through it, each inside one `enter()`
 * registration, and never closes or keeps it. The owner closes the descriptor only after every registration has been
 * released, so a path formed here can never name a reused descriptor number.
 */
export interface RootAnchor {
  /** The descriptor number. Meaningful only while `live()`. */
  readonly fd: number;
  /** `dev:ino` of the directory when it was opened. */
  readonly id: string;
  /** False once the owner has started closing: no new lookup may form a path. */
  live(): boolean;
  /** Registers one pending lookup. Returns its release, which must run in `finally`. Throws when not live. */
  enter(): () => void;
}

/** The descriptor-relative path of a directory under the anchored root: `/proc/self/fd/<fd>/<segments>`. */
export function anchoredPath(anchor: RootAnchor, segments: readonly string[]): string {
  return posix.join(`/proc/self/fd/${anchor.fd}`, ...segments);
}

/** Re-expresses an absolute path under `root` through the anchor. A path not under `root` is never passed through. */
export function viaAnchor(anchor: RootAnchor, root: string, abs: string): string {
  const r = splitNative(root, "linux");
  const a = splitNative(abs, "linux");
  if (a.length < r.length || r.some((s, i) => s !== a[i])) throw denied("symlink-escape", "the path leaves the worktree");
  return anchoredPath(anchor, a.slice(r.length));
}

/** Runs one file system call through the anchor, registered as pending for the owner's settlement. */
export async function throughAnchor<T>(anchor: RootAnchor, fn: () => Promise<T>): Promise<T> {
  if (!anchor.live()) throw denied("anchor-closed", "the root is no longer available for this call");
  const leave = anchor.enter();
  try {
    return await fn();
  } finally {
    leave();
  }
}
