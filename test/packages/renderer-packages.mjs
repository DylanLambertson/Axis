// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The own shell's renderer-side sources, in one place for the import rules (imports.test.mjs) and the renderer boundary
// pins (renderer-boundary.test.mjs), so a new renderer package is walked by both.

/** The own shell's renderer packages (docs/design/own-shell-plan.md section 1): they import only @axis/protocol and each other, never node:*. */
export const RENDERER_PACKAGES = new Set(["shell-core", "shell-sdk", "ui", "ui-editor"]);

/** The renderer's own sources inside the app (the preload and main are pinned by apps/desktop's tests). */
export const RENDERER_APP_DIRS = Object.freeze(["apps/desktop/renderer"]);
