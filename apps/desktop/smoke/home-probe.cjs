// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Mounted home checks (OS-8), run by home.test.mjs as Electron's main script. It loads the DEVELOPMENT bundle's page
// (dist/dev-app/renderer/index.html: the product's own page and its meta CSP, the fake daemon as its data) in a sandboxed window, once
// per scenario and theme, waits for the home to show what the scenario should, writes a screenshot, reads what the page
// shows, collects any CSP or Trusted Types report from the console, and prints one line `AXIS_HOME_PROBE <json>`.

const { app, BrowserWindow, nativeTheme } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const path = require("node:path");

const MARKER = "AXIS_HOME_PROBE ";
const appDir = process.argv[process.argv.length - 2];
const shots = process.argv[process.argv.length - 1];
const page = path.join(appDir, "renderer", "index.html");
const settle = (ms = 120) => new Promise((r) => setTimeout(r, ms));

/** What each scenario must show before its screenshot is taken. */
const READY = {
  demo: "billing-service",
  empty: "No projects yet",
  capped: "999+",
  hostile: "onerror=alert(1)",
  unavailable: "could not be read",
  stale: "may be out of date",
};

async function shoot(win, scenario, theme, reports) {
  nativeTheme.themeSource = theme;
  // The page is loaded as a file, so only its meta CSP applies here, not the axis-app scheme's header CSP (main/hardening.ts).
  // The hostile names are at the readers' length limits (80 and 64 characters; one longer, or with a control character,
  // makes the reader refuse the whole reply): in a narrow window they must wrap, so the main region's overflow check can fail.
  win.setContentSize(scenario === "hostile" ? 420 : 1100, 900);
  await win.loadURL("about:blank");
  await win.loadFile(page, { hash: "/home", search: `scenario=${scenario}` });
  const js = (s) => win.webContents.executeJavaScript(s);
  for (let i = 0; i < 80; i++) {
    const ok = await js(`document.documentElement.dataset.axisShell === "mounted" && document.body.textContent.includes(${JSON.stringify(READY[scenario])})`);
    if (ok) break;
    if (i === 79) throw new Error(`${scenario}: the home never showed ${READY[scenario]}`);
    await settle(150);
  }
  await settle();
  const image = await win.webContents.capturePage();
  mkdirSync(shots, { recursive: true });
  const file = path.join(shots, `home-${scenario}-${theme}.png`);
  writeFileSync(file, image.toPNG());
  const seen = await js(`(() => {
    const main = document.querySelector(".axis-main");
    const all = [...document.querySelectorAll(".axis-home *")];
    return {
      text: main ? main.innerText : "",
      elements: [...new Set(all.map((e) => e.tagName.toLowerCase()))].sort(),
      handlers: all.flatMap((e) => [...e.attributes].map((a) => a.name)).filter((n) => /^on/i.test(n)),
      urlAttributes: all.flatMap((e) => [...e.attributes].map((a) => a.name)).filter((n) => /^(href|src|srcset|action|formaction|xlink:href)$/i.test(n)),
      bidi: /[\\u202a-\\u202e\\u2066-\\u2069]/.test(document.body.textContent),
      // The main region scrolls inside itself, so its own overflow is what a too-wide row would show (the page never widens).
      overflow: Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, main ? main.scrollWidth - main.clientWidth : 0),
      theme: document.documentElement.dataset.theme,
      banner: document.body.textContent.includes("Sample data from the development scenario"),
    };
  })()`);
  return { file, bytes: image.toPNG().length, reports: reports.splice(0), ...seen };
}

/** Clicks a button by its text, then waits for `want` in the page; answers what the page then shows. */
async function clickFlow(win, scenario, button, want) {
  await win.loadURL("about:blank");
  await win.loadFile(page, { hash: "/home", search: `scenario=${scenario}` });
  const js = (s) => win.webContents.executeJavaScript(s);
  for (let i = 0; i < 80 && !(await js(`[...document.querySelectorAll("button")].some((b) => b.textContent === ${JSON.stringify(button)} && !b.disabled)`)); i++) await settle(150);
  const clicked = await js(`(() => { const b = [...document.querySelectorAll("button")].find((x) => x.textContent === ${JSON.stringify(button)} && !x.disabled); if (!b) return false; b.click(); return true; })()`);
  let shown = false;
  for (let i = 0; i < 80 && clicked && !(shown = await js(`document.body.textContent.includes(${JSON.stringify(want)})`)); i++) await settle(100);
  return { clicked, shown, text: await js(`(document.querySelector(".axis-main") || document.body).innerText`), live: await js(`(document.querySelector('[aria-live="polite"]') || {}).textContent || ""`) };
}

app.whenReady().then(async () => {
  const result = {};
  try {
    const win = new BrowserWindow({ width: 1100, height: 900, useContentSize: true, show: true, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    const reports = [];
    win.webContents.on("console-message", (event) => {
      const message = String(event.message ?? "");
      if (/Content Security Policy|Trusted ?Types|TrustedHTML|TrustedScript/i.test(message)) reports.push(message.slice(0, 200));
    });
    for (const scenario of Object.keys(READY)) {
      for (const theme of ["dark", "light"]) result[`${scenario}-${theme}`] = await shoot(win, scenario, theme, reports);
    }
    // The project actions against the development bundle's fake main (OS-9): the screens ask and show the closed outcome.
    result.trustClick = await clickFlow(win, "demo", "Trust to run…", "The repository is trusted to run.");
    result.addClick = await clickFlow(win, "empty", "Add project", "Added the repository read only.");
    result.untrustClick = await clickFlow(win, "demo", "Stop trusting", "The repository is read only now. Its runs were stopped.");
    result.clickReports = reports.splice(0);
  } catch (e) {
    result.error = String(e && e.stack ? e.stack : e);
  }
  process.stdout.write(`${MARKER}${JSON.stringify(result)}\n`);
  app.exit(0);
});
