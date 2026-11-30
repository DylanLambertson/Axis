// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-3p P5: the Electron main of the native conformance's level 1 (level1.mjs). Headless: no window is ever created, and it runs
// with --ozone-platform=headless, so it needs no display. Exit 0 only when every check passed; a hard stop after 160 seconds,
// inside the workflow step's 3 minutes, so a stuck run ends with its own message.
"use strict";
const { app } = require("electron");
// No window and no GPU: nothing here draws.
app.disableHardwareAcceleration();

const hardStop = setTimeout(() => {
  console.error("FAILED check: timeout: level 1 did not finish within 160 seconds");
  app.exit(3);
}, 160_000);

app.whenReady().then(async () => {
  let code = 1;
  try {
    const level1 = await import("./level1.mjs");
    const result = await level1.run(require("electron"), process.argv);
    console.log(`conformance level 1: ${JSON.stringify(result)}`);
    code = 0;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
  }
  clearTimeout(hardStop);
  app.exit(code);
});
