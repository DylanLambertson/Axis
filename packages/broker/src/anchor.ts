// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a (docs/design/files-contract.md sections 2, 3.8 and 3.9): a worktree root pinned as an open directory descriptor.

/**
 * An admitted root as an open directory descriptor, owned by the caller (the files admission in the host), never by the
 * broker. The broker only borrows it for one call: every lookup is one name through `/proc/self/fd/<fd>/` inside one
 * `enter()` registration (`walk.ts`), and it never closes or keeps the descriptor. The owner sets `live()` false before it
 * closes, and closes only once every registration has been released, so no path can name a reused descriptor number.
 */
export interface RootAnchor {
  /** The descriptor number. Meaningful only while `live()`. */
  readonly fd: number;
  /** `dev:ino` of the directory when it was opened. Checked again at every walk and around every open. */
  readonly id: string;
  /** False once the owner has started closing: no new lookup may form a path. */
  live(): boolean;
  /** Registers one pending lookup. Returns its release, which runs in `finally`. */
  enter(): () => void;
}
