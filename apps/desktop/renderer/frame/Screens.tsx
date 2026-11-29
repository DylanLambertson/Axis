// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// What each route shows for the frame's screen state (OS-6). Until the main seam (OS-3) connects the daemon, every
// route is in a service state; once it does, the home shows the home (OS-8) and every other route its own empty state
// until its module (OS-10, OS-12, OS-29) fills it.

import { homeViewOf, type IAxisScreenState, type IAxisSnapshot } from "@axis/shell-core";
import { HomeScreen } from "../home/HomeScreen.js";
import { EmptyState, LoadingState, ServiceState, type StateAction } from "../components/StateScreen.js";
import type { ModuleHost } from "@axis/shell-sdk";
import { ModuleScreen } from "../modules/ModuleScreen.js";
import type { IProjectActions } from "../projects/useProjectActions.js";
import { moduleRouteOf, type ModuleRouteTable, type NavRouteId, type RouteId } from "./routes.js";

const EMPTY: Readonly<Record<NavRouteId, { readonly title: string; readonly body: string; readonly action: string }>> = {
  home: { title: "Nothing needs you", body: "Approvals, failed runs and quiet terminals appear here first.", action: "New workspace" },
  workspaces: { title: "No workspaces yet", body: "Create a workspace to begin running agents. Each one is its own branch and folder.", action: "New workspace" },
  agents: { title: "No agents yet", body: "Start an agent in a workspace. Composer agents and CLI agents are listed together.", action: "New agent" },
  tasks: { title: "No tasks yet", body: "Create a task to hand work to an agent.", action: "New task" },
};

const NOT_YET = "This is not part of this build yet.";

/** The empty state's Add project: live with a bridge, else off with the reason. */
function addAction(screen: IAxisScreenState, actions: IProjectActions | undefined): StateAction {
  if (screen.readOnly) return { label: "Add project", disabledReason: "Projects cannot be added while the service is read only." };
  if (actions === undefined) return { label: "Add project", disabledReason: NOT_YET };
  if (actions.busy) return { label: "Add project", disabledReason: "Another project action is in progress." };
  return { label: "Add project", onClick: () => actions.run("add") };
}

/** The workspace ids a module route may name: the snapshot's workspace keys (never a project id). */
export const workspacesOf = (snapshot: IAxisSnapshot | undefined): ReadonlySet<string> => new Set((snapshot?.entries ?? []).map((e) => e.key));

/** The modules a route screen may show: the host and the routes it may name. */
export interface IRouteModules {
  readonly host: ModuleHost;
  readonly routes: ModuleRouteTable;
}

export function RouteScreen({ route, screen, snapshot, modules, actions }: { readonly route: RouteId; readonly screen: IAxisScreenState; readonly snapshot?: IAxisSnapshot | undefined; readonly modules?: IRouteModules | undefined; readonly actions?: IProjectActions | undefined }) {
  const moduleRoute = modules === undefined ? undefined : moduleRouteOf(route, modules.routes);
  if (route.startsWith("m/") && (moduleRoute === undefined || modules === undefined)) return <CoreScreen route="home" screen={screen} snapshot={snapshot} actions={actions} />;
  if (moduleRoute !== undefined && modules !== undefined && (screen.kind === "ready" || screen.kind === "empty")) {
    // Keyed by the route: another module or suffix is a new screen, with its own state and its own error boundary.
    return <ModuleScreen key={`${moduleRoute.moduleId}/${moduleRoute.suffix}/${moduleRoute.workspaceId ?? ""}`} host={modules.host} route={moduleRoute} workspaces={workspacesOf(snapshot)} />;
  }
  return <CoreScreen route={moduleRoute === undefined ? (route as NavRouteId) : "home"} screen={screen} snapshot={snapshot} actions={actions} />;
}

function CoreScreen({ route, screen, snapshot, actions }: { readonly route: NavRouteId; readonly screen: IAxisScreenState; readonly snapshot?: IAxisSnapshot | undefined; readonly actions?: IProjectActions | undefined }) {
  switch (screen.kind) {
    case "loading":
      return <LoadingState what={route} />;
    case "disconnected":
    case "failed":
    case "unreadable":
      return <ServiceState kind={screen.kind} />;
    case "empty":
      return (
        <>
          {actions?.message !== undefined && <p className="axis-outcome">{actions.message}</p>}
          <EmptyState title="No projects yet" body="Add a repository to start. It is read only until you trust it to run, and its checkout is never changed." action={addAction(screen, actions)} />
        </>
      );
    case "ready": {
      if (route === "home" && snapshot !== undefined) return <HomeScreen view={homeViewOf(snapshot)} actions={screen.readOnly ? undefined : actions} />;
      const e = EMPTY[route];
      return <EmptyState title={e.title} body={e.body} action={{ label: e.action, disabledReason: screen.readOnly ? "Nothing can be started while the service is read only." : NOT_YET }} />;
    }
  }
}
