// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A test-only module (OS-14a PR 1): a manifest and an activate that binds a plain route and a workspace route. Never in the
// app's module table and never in a bundle (apps/desktop/test/bundle.test.mjs).
import type { ModuleContext, ModuleEntry } from "@axis/shell-sdk";

export const SAMPLE_MANIFEST = {
  manifestVersion: 1,
  id: "axis.sample",
  version: "0.1.0",
  title: "Sample",
  requires: { contracts: { "axis.files/1": ["list"] } },
  contributes: {
    routes: [{ id: "view", title: "Sample view" }, { id: "ws", title: "Sample workspace", workspace: true }],
    navItems: [{ id: "view", title: "Sample", icon: "files", route: "view" }],
  },
};

export const sampleModule = (activate: (ctx: ModuleContext) => unknown = (ctx) => {
  ctx.bind.route("view", () => <p className="sample-view">Sample module view</p>);
  ctx.bind.route("ws", ({ workspaceId }: { readonly workspaceId?: string }) => <p className="sample-ws">Sample for {workspaceId}</p>);
}): ModuleEntry => ({ manifest: SAMPLE_MANIFEST, load: async () => ({ activate }) });
