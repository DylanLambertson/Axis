// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Shared fixtures for the shell-sdk tests.

/** A valid manifest using every contribution kind. */
export function full(): any {
  return {
    manifestVersion: 1,
    id: "axis.files",
    version: "1.0.0",
    title: "Files",
    requires: { contracts: { "axis.files/1": ["list", "stat", "read"] }, topics: ["workspaces"] },
    contributes: {
      routes: [{ id: "tree", title: "Files" }, { id: "workspace", title: "Workspace files", workspace: true }],
      navItems: [{ id: "files", title: "Files", icon: "files", route: "tree" }],
      workspaceTabs: [{ id: "files", title: "Files", route: "workspace", order: 10 }],
      projectHomeSections: [{ id: "recent", title: "Recent files" }],
      commands: [{ id: "reveal", title: "Reveal file", chord: "Mod+P" }],
      settings: [{ id: "hidden", title: "Show hidden files", type: "boolean", default: false }, { id: "sort", title: "Sort", type: "enum", default: "name", values: ["name", "kind"] }],
      intents: [{ intent: "openFile", priority: 10 }],
    },
  };
}

/** A promise with its settle functions, to pause an import or an activation. */
export function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (r: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (r: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets pending promise callbacks run. */
export const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
