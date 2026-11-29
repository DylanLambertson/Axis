// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The files module's manifest (OS-14a): data only, read by the registry before any of the module's code is loaded. Read
// only: the files contract's list and read, and the projects and worktrees lists to choose a workspace.
import type { ModuleManifest } from "@axis/shell-sdk";

export const manifest = {
  manifestVersion: 1,
  id: "axis.files",
  version: "0.1.0",
  title: "Files",
  requires: { contracts: { "axis.files/1": ["list", "read"], "axis.projects/1": ["list"], "axis.worktrees/1": ["list"] } },
  contributes: {
    routes: [{ id: "pick", title: "Files" }, { id: "tree", title: "Files", workspace: true }],
    navItems: [{ id: "files", title: "Files", icon: "files", route: "pick" }],
  },
} satisfies ModuleManifest;
