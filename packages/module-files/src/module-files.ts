// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The files module (OS-14a): a read-only file manager. The entry file is named for the module, so its chunk is
// chunks/module-files-<hash>.js. `activate` binds the start page and the workspace tree; each view
// reaches the daemon only through `ctx.daemon`, with the literal pairs its manifest declares.
import { createElement } from "react";
import type { ModuleContext } from "@axis/shell-sdk";
import { PickView } from "./pick.js";
import { TreeView } from "./tree.js";

export function activate(ctx: ModuleContext): void {
  ctx.bind.route("pick", () => createElement(PickView, { ctx }));
  ctx.bind.route("tree", ({ workspaceId }: { readonly workspaceId?: string }) => (workspaceId === undefined ? null : createElement(TreeView, { ctx, workspaceId })));
}
