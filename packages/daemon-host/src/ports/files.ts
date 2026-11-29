// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a (docs/design/files-contract.md): the files port. The binding (`bindings/files.ts`) admits the target, reads through
// the broker and returns the wire shapes; the handler (`handlers/files.ts`) owns identity, schemas, the fixed error texts and
// the reveal audit. Nothing that crosses this port holds a path outside the request's own, or any file system error text.
import type { FilesEntry, FilesReason } from "@axis/protocol";
import type { PortContext } from "./common.js";

export type FilesTarget = { readonly workspaceId: string } | { readonly projectId: string };

/** A refusal with a wire code and, for the codes that carry one, a reason from the closed `FILES_REFUSALS` set. */
export class FilesRefusal extends Error {
  constructor(
    readonly code: "E_NOT_FOUND" | "E_CONFLICT" | "E_INVALID_ARGUMENT" | "E_UNAVAILABLE" | "E_CANCELLED" | "E_INTERNAL",
    readonly reason?: FilesReason,
  ) {
    super("files refused");
    this.name = "FilesRefusal";
  }
}

export interface FilesListResult {
  readonly entries: readonly FilesEntry[];
  readonly nextCursor?: string;
}
export interface FilesStatResult {
  readonly kind: "file" | "dir" | "symlink" | "other";
  readonly size: number;
  readonly executable: boolean;
  readonly version: string;
  readonly sensitive: boolean;
  readonly protectedPath: boolean;
  readonly protectedRules: readonly string[];
  /**
   * RESERVED by the schema: `stat` follows a final link (contract section 3.4, an escaping link refuses `symlink_escape`),
   * so it answers the target's kind and never `symlink`, and this is never set. A listing shows a link with `escapes`.
   */
  readonly targetInside?: boolean;
}
export type FilesReadResult =
  | { readonly kind: "text"; readonly text: string; readonly size: number; readonly complete: boolean; readonly suspicious: boolean; readonly version: string; readonly contentDigest?: string }
  | { readonly kind: "binary"; readonly size: number; readonly version: string };

/**
 * Called by `read` for a sensitive file read with `reveal: true`, after the bytes are read and the identity rechecked, and
 * BEFORE they are returned. Synchronous; a throw fails the read closed. `rule` is the fixed label, never the path.
 */
export type RevealHook = (rule: string) => void;

export interface FilesService {
  list(target: FilesTarget, path: string, cursor: string | undefined, ctx: PortContext): Promise<FilesListResult>;
  stat(target: FilesTarget, path: string, ctx: PortContext): Promise<FilesStatResult>;
  read(target: FilesTarget, path: string, reveal: boolean, onReveal: RevealHook, ctx: PortContext): Promise<FilesReadResult>;
}
