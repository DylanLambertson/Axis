// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Module script checks (OS-7, the ESM renderer), run by modules.test.mjs as Electron's main script. It loads one fixture page
// (the product's own index.html and CSP, an entry built with the product's renderer options that dynamically imports a split
// chunk) twice in a sandboxed window: as a file, and through the axis-app scheme served by the product's own scheme handler
// with its header CSP (@axis/desktop-main). Each load reports the page title the entry sets once the chunk has loaded, and
// any CSP or Trusted Types report from the console. It prints one line `AXIS_MODULE_PROBE <json>`.

const { app, BrowserWindow, protocol, session } = require("electron");
const path = require("node:path");

const MARKER = "AXIS_MODULE_PROBE ";
const root = process.argv[process.argv.length - 1];
// The product's scheme code (an ES module package; Electron's Node loads it with require).
const desktopMain = require("@axis/desktop-main");

// The scheme must be privileged before ready, with the product's own privileges.
protocol.registerSchemesAsPrivileged(desktopMain.appSchemeRegistration().map((s) => ({ scheme: s.scheme, privileges: { ...s.privileges } })));

const settle = (ms) => new Promise((r) => setTimeout(r, ms));

async function load(win, how, reports) {
  await win.loadURL("about:blank");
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
    const ses = session.fromPartition("axis-module-probe");
    const handler = desktopMain.createAppSchemeHandler({ root, csp: desktopMain.buildCsp({ trustedTypesPolicies: [] }) });
    ses.protocol.handle(desktopMain.APP_SCHEME, async (request) => {
      const r = await handler.handle({ url: request.url, method: request.method });
      return new Response(r.body === null ? null : new Uint8Array(r.body), { status: r.status, headers: r.headers });
    });
    const win = new BrowserWindow({ show: false, webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false } });
    const reports = [];
    win.webContents.on("console-message", (event) => {
      const message = String(event.message ?? "");
      if (/Content Security Policy|Trusted ?Types|TrustedHTML|TrustedScript|module script|Failed to load|CORS/i.test(message)) reports.push(message.slice(0, 300));
    });
    result.file = await load(win, "file", reports);
    result.scheme = await load(win, "scheme", reports);
  } catch (e) {
    result.error = String(e && e.stack ? e.stack : e);
  }
  process.stdout.write(`${MARKER}${JSON.stringify(result)}\n`);
  app.exit(0);
});
