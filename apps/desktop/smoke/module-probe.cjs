// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Module script checks (OS-7, the ESM renderer), run by modules.test.mjs as Electron's main script. It loads one fixture page
// (the product's own index.html and CSP, an entry built with the product's renderer options that imports a shared chunk and
// dynamically imports a lazy one) in sandboxed windows: as a file, and through the axis-app scheme in a session set up by the
// product's own hardenAppSession (main/hardening.ts, compiled: its scheme handler and header CSP, permission policy and
// request filter, as packaged). Each load reports the page title the entry sets once the chunks have loaded, and any CSP
// or Trusted Types report from the console. It prints one line `AXIS_MODULE_PROBE <json>`.

const { app, BrowserWindow, protocol, session } = require("electron");
const path = require("node:path");

const MARKER = "AXIS_MODULE_PROBE ";
const root = process.argv[process.argv.length - 1];
const hardeningPath = process.argv[process.argv.length - 2];
// The product's scheme code (an ES module package; Electron's Node loads it with require).
const desktopMain = require("@axis/desktop-main");

// The scheme must be privileged before ready, with the product's own privileges.
protocol.registerSchemesAsPrivileged(desktopMain.appSchemeRegistration().map((s) => ({ scheme: s.scheme, privileges: { ...s.privileges } })));

const settle = (ms) => new Promise((r) => setTimeout(r, ms));

async function load(win, how, reports) {
  if (how === "file") await win.loadFile(path.join(root, "index.html"));
  else await win.loadURL(desktopMain.APP_URL);
  let title = "";
  for (let i = 0; i < 100; i++) {
    title = await win.webContents.executeJavaScript("document.title");
    if (title.startsWith("AXIS_MODULE_")) break;
    await settle(50);
  }
  return { url: win.webContents.getURL(), title, reports: reports.splice(0) };
}

app.whenReady().then(async () => {
  const result = {};
  try {
    const { hardenAppSession } = await import(require("node:url").pathToFileURL(hardeningPath).href);
    const reports = [];
    const watch = (win) =>
      win.webContents.on("console-message", (event) => {
        const message = String(event.message ?? "");
        if (/Content Security Policy|Trusted ?Types|TrustedHTML|TrustedScript|module script|Failed to load|CORS/i.test(message)) reports.push(message.slice(0, 300));
      });
    const web = { sandbox: true, contextIsolation: true, nodeIntegration: false };
    // As a file: a plain session (the hardened one's request filter refuses file:, as it should in the product).
    const fileWin = new BrowserWindow({ show: false, webPreferences: { ...web, session: session.fromPartition("axis-module-probe-file") } });
    watch(fileWin);
    result.file = await load(fileWin, "file", reports);
    // Through the scheme: the product's own hardened session, as packaged.
    const appSession = session.fromPartition("axis-module-probe-app");
    hardenAppSession(appSession, { bundleRoot: root, packaged: true });
    const appWin = new BrowserWindow({ show: false, webPreferences: { ...web, session: appSession } });
    watch(appWin);
    result.scheme = await load(appWin, "scheme", reports);
  } catch (e) {
    result.error = String(e && e.stack ? e.stack : e);
  }
  process.stdout.write(`${MARKER}${JSON.stringify(result)}\n`);
  app.exit(0);
});
