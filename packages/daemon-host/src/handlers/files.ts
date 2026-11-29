// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a (docs/design/files-contract.md sections 3.5, 4 and 5): `axis.files/1` `list` and `stat` (read, tier 0) and `read`
// (read, tier 1), user only. The handler owns who is acting (`ctx.identity` only), the schemas on both sides, the fixed error
// texts and the reveal audit row; the binding owns admission and every file system step.
import type { AuditEventInput } from "@axis/audit";
import { DaemonError, type Handler, type HandlerContext } from "@axis/daemon";
import {
  filesListRequestSchema,
  filesListResponseSchema,
  filesReadRequestSchema,
  filesReadResponseSchema,
  filesReasonSchema,
  filesStatRequestSchema,
  filesStatResponseSchema,
} from "@axis/protocol";
import type { PortContext } from "../ports/common.js";
import { FilesRefusal, type FilesService, type FilesTarget } from "../ports/files.js";

/** The payload keys of the reveal row: the connection and the fixed rule label, never a path or content. */
export const FILES_PAYLOAD_ALLOWLIST: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "files.reveal": Object.freeze(["connectionId", "rule"]),
});

export interface FilesRevealEvent {
  readonly action: "files.reveal";
  readonly actor: "user";
  /** `workspace:<id>` or `project:<id>`. */
  readonly target: string;
  readonly connectionId: string;
  readonly rule: string;
}
/** Synchronous; a throw fails the read closed (`E_INTERNAL`), and no byte is returned. */
export interface FilesAuditSink {
  append(event: FilesRevealEvent): void;
}
export interface FilesAuditWriter {
  append(event: AuditEventInput): unknown;
}
export function createFilesAuditSink(writer: FilesAuditWriter): FilesAuditSink {
  return {
    append(e: FilesRevealEvent): void {
      const r = writer.append({ actor: e.actor, action: e.action, target: e.target, outcome: "success", payload: { connectionId: e.connectionId, rule: e.rule } });
      if (typeof (r as { then?: unknown } | null | undefined)?.then === "function") throw new Error("the audit sink must be synchronous");
    },
  };
}

const TEXT = {
  E_NOT_FOUND: "The file was not found.",
  E_CONFLICT: "The file cannot be shown in its current state.",
  E_INVALID_ARGUMENT: "The files request is invalid.",
  E_UNAVAILABLE: "Files are not available right now.",
  E_CANCELLED: "The request was cancelled.",
  E_INTERNAL: "The files request could not be completed.",
} as const;
type Code = keyof typeof TEXT;

function fail(code: Code, reason?: string): never {
  // Only a reason of the closed wire set crosses, and only for the codes that carry one.
  const r = reason === undefined || code === "E_UNAVAILABLE" || code === "E_CANCELLED" || code === "E_INTERNAL" ? undefined : filesReasonSchema.safeParse(reason);
  throw new DaemonError(code, TEXT[code], r?.success === true ? { reason: r.data } : undefined);
}
function mapError(e: unknown): never {
  if (e instanceof FilesRefusal) return fail(e.code, e.reason);
  return fail("E_UNAVAILABLE");
}
const targetLabel = (t: FilesTarget): string => ("projectId" in t ? `project:${t.projectId}` : `workspace:${t.workspaceId}`);
const targetOf = (t: { readonly workspaceId?: string; readonly projectId?: string }): FilesTarget =>
  t.workspaceId !== undefined ? { workspaceId: t.workspaceId } : { projectId: t.projectId as string };

export interface FilesHandlerDeps {
  readonly files: FilesService;
  readonly audit: FilesAuditSink;
}

/** The common head of every method: cancellation, the user-only actor, and the port context from the attested identity. */
function begin(context: HandlerContext): PortContext {
  if (context.signal.aborted) return fail("E_CANCELLED");
  const { identity } = context;
  // The user's own desktop connection only (a web tunnel is the user actor too, with client kind web). A handler cannot raise
  // E_POLICY_DENIED: any other caller gets the same not-found as an unknown target.
  if (identity.actor !== "user" || identity.clientKind !== "desktop") return fail("E_NOT_FOUND", "not_found");
  return { caller: { actor: identity.actor, connectionId: identity.connectionId, windowId: identity.windowId }, signal: context.signal };
}
/** A reply the response schema refuses is a bug here, never sent. */
function checked<T>(schema: { safeParse(v: unknown): { success: boolean } }, value: T): T {
  if (!schema.safeParse(value).success) return fail("E_INTERNAL");
  return value;
}

export function createFilesHandlers(deps: FilesHandlerDeps): { readonly list: Handler; readonly stat: Handler; readonly read: Handler } {
  const list: Handler = async (context: HandlerContext, payload: never) => {
    const ctx = begin(context);
    const req = filesListRequestSchema.safeParse(payload);
    if (!req.success) return fail("E_INVALID_ARGUMENT");
    const out = await deps.files.list(targetOf(req.data.target), req.data.path, req.data.cursor, ctx).catch(mapError);
    return checked(filesListResponseSchema, out);
  };
  const stat: Handler = async (context: HandlerContext, payload: never) => {
    const ctx = begin(context);
    const req = filesStatRequestSchema.safeParse(payload);
    if (!req.success) return fail("E_INVALID_ARGUMENT");
    const out = await deps.files.stat(targetOf(req.data.target), req.data.path, ctx).catch(mapError);
    return checked(filesStatResponseSchema, out);
  };
  const read: Handler = async (context: HandlerContext, payload: never) => {
    const ctx = begin(context);
    const req = filesReadRequestSchema.safeParse(payload);
    if (!req.success) return fail("E_INVALID_ARGUMENT");
    const target = targetOf(req.data.target);
    const onReveal = (rule: string): void =>
      deps.audit.append({ action: "files.reveal", actor: "user", target: targetLabel(target), connectionId: context.identity.connectionId, rule });
    const out = await deps.files.read(target, req.data.path, req.data.reveal === true, onReveal, ctx).catch(mapError);
    return checked(filesReadResponseSchema, out);
  };
  return { list, stat, read };
}
