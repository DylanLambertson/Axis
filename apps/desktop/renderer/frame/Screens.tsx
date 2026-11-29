// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// What each route shows for the frame's screen state (OS-6). Until the main seam (OS-3) connects the daemon, every
// route is in a service state; once it does, the home shows the home (OS-8) and every other route its own empty state
// until its module (OS-10, OS-12, OS-29) fills it.

import { homeViewOf, type IAxisScreenState, type IAxisSnapshot } from "@axis/shell-core";
import { HomeScreen } from "../home/HomeScreen.js";
import { EmptyState, LoadingState, ServiceState } from "../components/StateScreen.js";
import type { ModuleHost } from "@axis/shell-sdk";
import { ModuleScreen } from "../modules/ModuleScreen.js";
import { moduleRouteOf, type ModuleRouteTable, type NavRouteId, type RouteId } from "./routes.js";

const EMPTY: Readonly<Record<NavRouteId, { readonly title: string; readonly body: string; readonly action: string }>> = {
  home: { title: "Nothing needs you", body: "Approvals, failed runs and quiet terminals appear here first.", action: "New workspace" },
  workspaces: { title: "No workspaces yet", body: "Create a workspace to begin running agents. Each one is its own branch and folder.", action: "New workspace" },
  agents: { title: "No agents yet", body: "Start an agent in a workspace. Composer agents and CLI agents are listed together.", action: "New agent" },
  tasks: { title: "No tasks yet", body: "Create a task to hand work to an agent.", action: "New task" },
};

const NOT_YET = "This is not part of this build yet.";

/** The workspace ids a module route may name: the snapshot's workspace keys (never a project id). */
export const workspacesOf = (snapshot: IAxisSnapshot | undefined): ReadonlySet<string> => new Set((snapshot?.entries ?? []).map((e) => e.key));

/** The modules a route screen may show: the host and the routes it may name. */
export interface IRouteModules {
  readonly host: ModuleHost;
  readonly routes: ModuleRouteTable;
}

export function RouteScreen({ route, screen, snapshot, modules }: { readonly route: RouteId; readonly screen: IAxisScreenState; readonly snapshot?: IAxisSnapshot | undefined; readonly modules?: IRouteModules | undefined }) {
  const moduleRoute = modules === undefined ? undefined : moduleRouteOf(route, modules.routes);
  if (route.startsWith("m/") && (moduleRoute === undefined || modules === undefined)) return <CoreScreen route="home" screen={screen} snapshot={snapshot} />;
  if (moduleRoute !== undefined && modules !== undefined && (screen.kind === "ready" || screen.kind === "empty")) {
    // Keyed by the route: another module or suffix is a new screen, with its own state and its own error boundary.
    return <ModuleScreen key={`${moduleRoute.moduleId}/${moduleRoute.suffix}/${moduleRoute.workspaceId ?? ""}`} host={modules.host} route={moduleRoute} workspaces={workspacesOf(snapshot)} />;
  }
  return <CoreScreen route={moduleRoute === undefined ? (route as NavRouteId) : "home"} screen={screen} snapshot={snapshot} />;
}

function CoreScreen({ route, screen, snapshot }: { readonly route: NavRouteId; readonly screen: IAxisScreenState; readonly snapshot?: IAxisSnapshot | undefined }) {
  switch (screen.kind) {
    case "loading":
      return <LoadingState what={route} />;
    case "disconnected":
    case "failed":
    case "unreadable":
      return <ServiceState kind={screen.kind} />;
    case "empty":
      return (
        <EmptyState
          title="No projects yet"
          body="Add a repository to start. It is read only until you trust it to run, and its checkout is never changed."
          action={{ label: "Add project", disabledReason: screen.readOnly ? "Projects cannot be added while the service is read only." : NOT_YET }}
        />
      );
    case "ready": {
      if (route === "home" && snapshot !== undefined) return <HomeScreen view={homeViewOf(snapshot)} />;
      const e = EMPTY[route];
      return <EmptyState title={e.title} body={e.body} action={{ label: e.action, disabledReason: screen.readOnly ? "Nothing can be started while the service is read only." : NOT_YET }} />;
    }
  }
}
