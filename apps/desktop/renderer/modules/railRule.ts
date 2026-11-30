// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Whether the rail shows the modules' items (OS-3.2b, decision D2). A module page reads the daemon, so its item shows only
// while there is one to read: with a client that is connecting, ready or degraded. It hides when the daemon is down or has
// failed, and with no client at all. Once hidden it comes back on `ready` or `degraded` (a degraded daemon is usable and may stay
// degraded), not on each `connecting` of the reconnect loop (down, connecting, down every backoff of up to 30 s would make it
// blink). A module route's hash while hidden lands on
// the core screen (frame/Screens.tsx falls back when the screen is not ready); the route table stays, so a reconnect restores
// the page without a navigation.
import { useRef } from "react";
import type { AxisDaemonStatus } from "@axis/shell-core";

export function railShowsModules(shown: boolean, status: AxisDaemonStatus["kind"] | undefined, hasClient: boolean): boolean {
  if (!hasClient || status === undefined || status === "down" || status === "failed") return false;
  if (status === "ready" || status === "degraded") return true;
  return shown; // connecting: as it was
}

/** The rule as a hook: shown from the start while the first connect runs; then as `railShowsModules` says. */
export function useRailShowsModules(status: AxisDaemonStatus["kind"] | undefined, hasClient: boolean): boolean {
  const shown = useRef(true);
  shown.current = railShowsModules(shown.current, status, hasClient);
  return shown.current;
}
