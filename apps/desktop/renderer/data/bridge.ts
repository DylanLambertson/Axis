// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The renderer's one bridge to the preload (OS-20 R1: the single PORT_MODULES entry; no other renderer file may read the
// preload's global or listen for messages). It holds a closure over the preload's `projectAction` and one message listener
// that passes on only what main answered this page: a message whose source is this window, whose origin is the page's
// own, and whose channel is the project result channel. What it passes on is read strictly by @axis/shell-core's client
// (readOwnProjectAnswer); nothing here reads or shows its text. The connect path (OS-3.2b) extends this file; it does not
// add a second one.
// Only the renderer entry (main.tsx) imports this file (pinned in test/packages/renderer-boundary.test.mjs): any other
// importer could send main a bare request.
//
// What this is NOT: a security boundary. The preload exposes its four functions to every script in the page and checks
// nothing itself (main checks the sender, the payload, one action per window and the bound id, and draws every dialog), so
// a script running in this window could call `projectAction` or post a forged answer. This file and R1 are a source
// discipline that keeps the shell's own code to one reviewed path; they hold only because no untrusted script runs in the
// page, which the CSP (script-src 'self', no inline, no eval) and Trusted Types back at run time.
import { AxisOwnProjectClient, type AxisOwnProjectRequest, type IAxisProjectBridge } from "@axis/shell-core";

/** The channel the preload re-posts main's project answers on (apps/desktop/preload/preload.ts). */
export const PROJECT_RESULT_CHANNEL = "axis:projectActionResult";

type ProjectAction = (nonce: string, action: string, projectId?: string) => void;

/** An own data property's value, or undefined (an accessor is never run). */
function own(value: object, key: string): unknown {
  const d = Object.getOwnPropertyDescriptor(value, key);
  return d !== undefined && "value" in d ? d.value : undefined;
}

/** The project bridge over the preload, or undefined when the page has none (the development bundle, a test page). */
export function preloadProjectBridge(): IAxisProjectBridge | undefined {
  const api: unknown = (window as unknown as { readonly axis?: unknown }).axis;
  if (typeof api !== "object" || api === null) return undefined;
  const projectAction = own(api, "projectAction");
  if (typeof projectAction !== "function") return undefined;
  const call = projectAction as ProjectAction;
  const origin = window.location.origin;
  return Object.freeze({
    send(request: AxisOwnProjectRequest): void {
      if (request.action === "open") call(request.nonce, request.action, request.projectId);
      else call(request.nonce, request.action);
    },
    onAnswer(listener: (data: unknown) => void): () => void {
      const onMessage = (event: MessageEvent): void => {
        if (event.source !== window || event.origin !== origin) return;
        const message: unknown = event.data;
        if (typeof message !== "object" || message === null) return;
        try {
          if (own(message, "channel") !== PROJECT_RESULT_CHANNEL) return;
          listener(own(message, "data"));
        } catch {
          // A message whose properties cannot be read settles nothing.
        }
      };
      window.addEventListener("message", onMessage);
      return () => window.removeEventListener("message", onMessage);
    },
  });
}

/** The project actions' client over the preload, each nonce 16 random bytes; undefined without a preload. */
export function preloadProjectClient(): AxisOwnProjectClient | undefined {
  const bridge = preloadProjectBridge();
  return bridge === undefined ? undefined : new AxisOwnProjectClient(bridge, (n) => crypto.getRandomValues(new Uint8Array(n)));
}
