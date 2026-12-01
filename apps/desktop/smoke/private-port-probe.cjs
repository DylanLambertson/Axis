// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The private port probe (private-port.test.mjs), run as Electron's main script. It loads the fixture page (the product's
// index.html and CSP, an entry built from the real bridge, a hostile chunk) through the axis-app scheme in the product's
// hardened session, with the REAL built preload and the product's web preferences. As main it answers `axis:connect` with a
// port (and the protocol's welcome over it) and `axis:terminalPort` with a port, both by `webContents.postMessage`, as the real
// main does. One window: `late`, then a reload of it, then `early`, `pagehide` and `control`, each a new document; it reports each page's
// title, with what main saw: each connect's nonce and whether its port was closed (the old document's is dead), and how many
// terminal ports the page closed. One line `AXIS_PRIVATE_PROBE <json>`.
const { app, BrowserWindow, ipcMain, MessageChannelMain, protocol, session } = require("electron");

const MARKER = "AXIS_PRIVATE_PROBE ";
const [hardeningPath, root, preload] = process.argv.slice(-3);
const desktopMain = require("@axis/desktop-main");
const WELCOME = { type: "welcome", protocolVersion: 1, contracts: [{ id: "axis.projects", version: 1 }], limits: { maxMessageBytes: 1_048_576, maxInFlight: 16, maxTimeoutMs: 30_000 } };

protocol.registerSchemesAsPrivileged(desktopMain.appSchemeRegistration().map((s) => ({ scheme: s.scheme, privileges: { ...s.privileges } })));
const settle = (ms) => new Promise((r) => setTimeout(r, ms));

const connects = [];
let terminalsClosed = 0;
ipcMain.on("axis:connect", (event, nonce) => {
  const { port1, port2 } = new MessageChannelMain();
  const c = { nonce, closed: false };
  connects.push(c);
  port1.on("message", (m) => {
    if (m.data && m.data.type === "hello") port1.postMessage(WELCOME);
  });
  port1.on("close", () => (c.closed = true));
  port1.start();
  event.sender.postMessage("axis:connectResult", { nonce, pty: "not_available" }, [port2]);
});
ipcMain.on("axis:terminalPort", (event, payload) => {
  const { port1, port2 } = new MessageChannelMain();
  port1.on("close", () => terminalsClosed++);
  port1.start();
  event.sender.postMessage("axis:terminalPortResult", { nonce: payload && payload.nonce, terminal: "term-1" }, [port2]);
});

async function title(win) {
  for (let i = 0; i < 200; i++) {
    const t = await win.webContents.executeJavaScript("document.title");
    if (t.startsWith("AXIS_PRIVATE:")) return JSON.parse(t.slice("AXIS_PRIVATE:".length));
    await settle(50);
  }
  return { error: "no title" };
}

app.whenReady().then(async () => {
  const result = {};
  try {
    const { hardenAppSession } = await import(require("node:url").pathToFileURL(hardeningPath).href);
    const prefs = desktopMain.appWebPreferences({ preload, packaged: true });
    hardenAppSession(session.fromPartition(prefs.partition), { bundleRoot: root, packaged: true });
    const reports = [];
    // One window: each variant is a new document of it (the fragment set, then a reload), as a reload is in the product.
    const win = new BrowserWindow({ show: false, webPreferences: { ...prefs } });
    win.webContents.on("console-message", (e) => {
      const m = String(e.message ?? "");
      if (/Content Security Policy|Trusted ?Types|Uncaught/i.test(m)) reports.push(m.slice(0, 300));
    });
    const open = async (variant) => {
      await win.webContents.executeJavaScript(`document.title = ""; location.hash = ${JSON.stringify(variant)}; 1`);
      win.webContents.reload();
      await settle(300);
      return title(win);
    };
    await win.loadURL(`${desktopMain.APP_URL}#late`);
    result.late = await title(win);
    await settle(300);
    result.terminalsClosedLive = terminalsClosed; // the page closed it while alive: it arrived on the private port
    const before = connects.length;
    result.reload = await open("late");
    await settle(300);
    result.reloadConnects = connects.slice(before - 1).map((c) => ({ closed: c.closed }));
    result.freshNonce = connects.length === before + 1 && connects[before].nonce !== connects[before - 1].nonce;
    result.early = await open("early");
    result.pagehide = await open("pagehide");
    result.control = await open("control");
    win.destroy();
    result.connects = connects.length;
    result.terminalsClosed = terminalsClosed;
    result.reports = reports;
  } catch (e) {
    result.error = String(e && e.stack ? e.stack : e);
  }
  process.stdout.write(`${MARKER}${JSON.stringify(result)}\n`);
  app.exit(0);
});
