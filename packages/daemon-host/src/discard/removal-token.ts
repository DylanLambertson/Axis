// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The authority of a workspace removal's releases (DC-4f, docs/design/discard-workspace-removal.md section 3): a removal
// token, an unforgeable in-process capability minted by the removal of ONE workspace and live only while that removal
// runs, or `RECOVERY`, the authority of startup recovery alone. Only `discard/removal.ts` imports this module (a source
// pin): a handler can never mint a token or name recovery.
import { randomBytes } from "node:crypto";

const MINT = Symbol("removal token");
const live = new WeakSet<object>();

/** A removal's token: bound to one workspace and one run of its removal; never a string, never stored, logged or sent. */
export class RemovalToken {
  readonly workspaceId: string;
  readonly removalId: string;
  constructor(mint: symbol, workspaceId: string) {
    if (mint !== MINT) throw new TypeError("a removal token is minted by the removal only");
    this.workspaceId = workspaceId;
    this.removalId = randomBytes(16).toString("hex");
    Object.freeze(this);
  }
}

/** Startup recovery's authority: the workspace's own `REMOVING` state, written only after the user's tier-4 consent. */
export const RECOVERY: unique symbol = Symbol("removal recovery");

export function mintRemovalToken(workspaceId: string): RemovalToken {
  const t = new RemovalToken(MINT, workspaceId);
  live.add(t);
  return t;
}

/** Ends a token: called by the removal in a `finally`, whatever happened. */
export function endRemovalToken(token: RemovalToken): void {
  live.delete(token);
}

/**
 * Who a removal release is for: a LIVE token of exactly this workspace answers "user" (the user's confirmed removal);
 * `RECOVERY` answers "daemon"; anything else (a forged object, a string, an ended token, another workspace's) undefined.
 */
export function removalActor(authority: unknown, workspaceId: string): "user" | "daemon" | undefined {
  if (authority === RECOVERY) return "daemon";
  if (typeof authority !== "object" || authority === null || !live.has(authority)) return undefined;
  return (authority as RemovalToken).workspaceId === workspaceId ? "user" : undefined;
}
