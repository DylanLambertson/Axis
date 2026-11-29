// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A module route on screen (OS-14a): the host starts the module on first use; until it is active the page says so in the
// core's own words, and a switched-off, failed or unbound module shows the core's fixed sentence, never text of the
// module. The route's component is rendered with the route's workspace id only, inside a boundary, so a component that
// throws shows the failure sentence instead of taking the frame down.

import { Component, createElement, useEffect, useState, type ReactNode } from "react";
import type { ModuleHost } from "@axis/shell-sdk";
import { LoadingState } from "../components/StateScreen.js";

export const MODULE_OFF = "This part of the app is switched off.";
export const MODULE_FAILED = "This part of the app could not start. Reload the window to try again.";
export const WORKSPACE_GONE = "That workspace is not open in this window.";

function Sentence({ text }: { readonly text: string }) {
  return (
    <section className="axis-state axis-state--module" aria-label={text}>
      <p className="axis-state__body">{text}</p>
    </section>
  );
}

export class Boundary extends Component<{ readonly children: ReactNode }, { readonly broken: boolean }> {
  override state = { broken: false };
  static getDerivedStateFromError(): { broken: boolean } {
    return { broken: true };
  }
  override render(): ReactNode {
    return this.state.broken ? <Sentence text={MODULE_FAILED} /> : this.props.children;
  }
}

export interface IModuleRoute {
  readonly moduleId: string;
  readonly suffix: string;
  readonly workspaceId?: string;
}

export function ModuleScreen({ host, route, workspaces }: { readonly host: ModuleHost; readonly route: IModuleRoute; readonly workspaces: ReadonlySet<string> }) {
  const [state, setState] = useState(() => host.stateOf(route.moduleId));
  // A workspace that is not open is said before anything starts: the module is not started for it.
  const workspaceGone = route.workspaceId !== undefined && !workspaces.has(route.workspaceId);
  useEffect(() => {
    if (workspaceGone) return undefined;
    let live = true;
    const follow = () => {
      if (live) setState(host.stateOf(route.moduleId));
    };
    // The page follows the module: switched off or failed while open shows the right sentence.
    const watch = host.onChange(follow);
    follow();
    void host.use(route.moduleId).then(follow);
    return () => {
      live = false;
      watch.dispose();
    };
  }, [host, route.moduleId, workspaceGone]);
  if (workspaceGone) return <Sentence text={WORKSPACE_GONE} />;
  if (state === "disabled") return <Sentence text={MODULE_OFF} />;
  if (state === "failed" || state === undefined) return <Sentence text={MODULE_FAILED} />;
  if (state !== "active") return <LoadingState what={route.suffix} />;
  const view = host.routeOf(route.moduleId, route.suffix);
  if (typeof view !== "function") return <Sentence text={MODULE_FAILED} />;
  return <Boundary>{createElement(view as (props: { readonly workspaceId?: string }) => ReactNode, route.workspaceId === undefined ? {} : { workspaceId: route.workspaceId })}</Boundary>;
}
