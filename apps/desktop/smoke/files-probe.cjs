// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The files module in Electron (OS-14a), run by files.test.mjs as Electron's main script. On the DEVELOPMENT bundle (the
// fake daemon's recorded tree) it walks the module in both themes: the start page, a folder, a hostile name, a file's text,
// a long file, binary and cut files, a sensitive file, symlinks, paging, a daemon without axis.files, files clicked in a
// row (each cancels the read before it), and the daemon's busy answer; on the fixture page (files-boundary-page.tsx) a throwing component and a module page following its host.
// It writes screenshots, collects CSP and Trusted Types reports, and prints one line `AXIS_FILES_PROBE <json>`.

const { app, BrowserWindow, nativeTheme } = require("electron");
const { mkdirSync, writeFileSync } = require("node:fs");
const path = require("node:path");

const MARKER = "AXIS_FILES_PROBE ";
const [devApp, shots, fixture] = process.argv.slice(-3);
const settle = (ms = 100) => new Promise((r) => setTimeout(r, ms));

function driver(win, reports) {
  const js = (s) => win.webContents.executeJavaScript(s);
  const has = (t) => js(`(document.querySelector(".axis-main") || document.body).innerText.includes(${JSON.stringify(t)})`);
  const until = async (what, test, tries = 100) => {
    for (let i = 0; i < tries; i++) {
      if (await test()) return;
      await settle(100);
    }
    throw new Error(`never: ${what}`);
  };
  const click = async (text) => {
    await until(`a button "${text}"`, () => js(`[...document.querySelectorAll(".axis-main button")].some((b) => b.textContent === ${JSON.stringify(text)} && !b.disabled)`));
    await js(`[...document.querySelectorAll(".axis-main button")].find((b) => b.textContent === ${JSON.stringify(text)} && !b.disabled).click()`);
  };
  const open = async (file, hash, search = "") => {
    await win.loadURL("about:blank");
    await win.loadFile(file, { hash, search });
    await until("mounted", () => js(`document.documentElement.dataset.axisShell === "mounted"`));
  };
  const shoot = async (name) => {
    await settle(150);
    const png = (await win.webContents.capturePage()).toPNG();
    mkdirSync(shots, { recursive: true });
    writeFileSync(path.join(shots, `${name}.png`), png);
    return png.length;
  };
  /** What the module's part of the page holds: its text, its elements, handler and URL attributes, and the <pre>s. */
  const look = () =>
    js(`(() => {
      const main = document.querySelector(".axis-main");
      const all = [...main.querySelectorAll("*")];
      const attrs = all.flatMap((e) => [...e.attributes].map((a) => a.name));
      return {
        text: main.innerText,
        elements: [...new Set(all.map((e) => e.tagName.toLowerCase()))].sort(),
        handlers: attrs.filter((n) => /^on/i.test(n)),
        urlAttributes: attrs.filter((n) => /^(href|src|srcset|action|formaction|xlink:href)$/i.test(n)),
        pres: [...main.querySelectorAll("pre")].map((p) => ({ nodes: p.childNodes.length, textNode: p.firstChild !== null && p.firstChild.nodeType === 3, lines: p.textContent.split("\\n").length, text: p.textContent.slice(0, 200), scrolls: p.scrollHeight > p.clientHeight })),
        overflow: Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, main.scrollWidth - main.clientWidth),
        theme: document.documentElement.dataset.theme,
        reveal: /reveal/i.test(main.innerText) || attrs.some((n) => /reveal/i.test(n)),
        nav: [...document.querySelectorAll(".axis-rail__item")].map((b) => b.textContent),
        status: (main.querySelector(".axis-files__live") || {}).textContent || "",
        where: (main.querySelector(".axis-files__where") || {}).textContent || "",
        file: (main.querySelector(".axis-files__file") || {}).textContent || "",
      };
    })()`);
  return { js, has, until, click, open, shoot, look, reports };
}

async function walk(win, theme, reports) {
  nativeTheme.themeSource = theme;
  const d = driver(win, reports);
  const page = path.join(devApp, "renderer", "index.html");
  const r = {};
  await d.open(page, "/m/files/pick", "scenario=demo");
  await d.until("the start page", () => d.has("fix/proration-rounding"));
  r.pick = { ...(await d.look()), bytes: await d.shoot(`files-pick-${theme}`) };
  // At 420 CSS px a long branch name must not squeeze the Open button into a column.
  win.setContentSize(420, 900);
  await settle(300);
  r.narrow = { ...(await d.look()), go: await d.js(`[...document.querySelectorAll(".axis-files__go")].map((b) => ({ h: Math.round(b.getBoundingClientRect().height), w: Math.round(b.getBoundingClientRect().width), name: b.textContent }))`), bytes: await d.shoot(`files-pick-420-${theme}`) };
  win.setContentSize(1100, 900);
  await settle(300);
  await d.click("Open");
  await d.until("the tree", () => d.has("README.md"));
  r.hash = await d.js("location.hash");
  r.root = { ...(await d.look()), bytes: await d.shoot(`files-root-${theme}`) };
  await d.click("<img src=x onerror=alert(1)>.md");
  await d.until("the hostile file", () => d.has("The file behind a hostile name."));
  r.hostile = await d.look();
  await d.click("README.md");
  await d.until("README", () => d.has("stays text"));
  r.readme = { ...(await d.look()), bytes: await d.shoot(`files-text-${theme}`) };
  await d.click(".env");
  await d.until("sensitive", () => d.has("Sensitive file: not shown."));
  r.sensitive = { ...(await d.look()), bytes: await d.shoot(`files-sensitive-${theme}`) };
  await d.click("logo.png");
  await d.until("binary", () => d.has("Not shown here (47 KB)"));
  r.binary = await d.look();
  await d.click("dump.sql");
  await d.until("cut", () => d.has("Not shown here (9.0 MB)"));
  r.cut = await d.look();
  await d.click("Show more");
  await d.until("the second page", () => d.has("bad�name"));
  r.paged = await d.look();
  await d.click("src");
  await d.until("src shown", () => d.has("proration.ts"));
  r.focusAfterFolder = await d.js(`({ tag: document.activeElement.tagName.toLowerCase(), cls: document.activeElement.className, text: document.activeElement.textContent })`);
  await d.click("long.ts");
  await d.until("the long file", () => d.has("const line1199"));
  r.long = { ...(await d.look()), bytes: await d.shoot(`files-long-${theme}`) };
  await d.click("Up");
  await d.click("many");
  await d.click("Show more");
  await d.click("Show more");
  await d.until("the last page", () => d.has("item-23.txt"));
  r.many = await d.look();
  // A daemon whose welcome has no axis.files: a closed sentence, never an error text.
  await d.open(page, "/m/files/tree/ws-proration", "scenario=nofiles");
  await d.until("not available", () => d.has("Files are not available on this system."));
  r.nofiles = { ...(await d.look()), bytes: await d.shoot(`files-nofiles-${theme}`) };
  // Every reply takes 1.5 s: four files clicked in a row, then the next page. Each new file cancels the read before it
  // (OS-3.2b), so the reads never pile up to the core's cap: the last file is shown and Busy never appears.
  await d.open(page, "/m/files/tree/ws-proration", "scenario=slow");
  await d.until("the slow tree", () => d.has("README.md"), 150);
  for (const f of ["README.md", "logo.png", "dump.sql", "<img src=x onerror=alert(1)>.md"]) await d.click(f);
  await d.click("Show more");
  await d.until("the last read answers", () => d.has("The file behind a hostile name."), 100);
  r.rapid = { ...(await d.look()), busySeen: await d.has("Busy right now.") };
  // The daemon answering a read at its own limit (E_BACKPRESSURE): the closed Busy sentence, the folder kept.
  await d.open(page, "/m/files/tree/ws-proration", "scenario=busy");
  await d.until("the busy tree", () => d.has("README.md"));
  await d.click("README.md");
  await d.until("busy", () => d.has("Busy right now."));
  r.busy = { ...(await d.look()), bytes: await d.shoot(`files-busy-${theme}`) };
  // The fixture page: a throwing component, a slow module, a module failing late.
  const fx = path.join(fixture, "index.html");
  await d.open(fx, "/m/boom/view");
  await d.until("the boundary", () => d.has("This part of the app could not start."));
  r.boom = { ...(await d.look()), bytes: await d.shoot(`files-boundary-${theme}`) };
  await d.js(`location.hash = "#/m/files/pick"`);
  await d.until("the frame still works", () => d.has("fix/proration-rounding"));
  r.afterBoom = await d.look();
  await d.open(fx, "/m/slow/view");
  r.slowFirst = await d.js(`({ loading: document.querySelector(".axis-main .axis-state--loading") !== null, view: document.querySelector(".slow-view") !== null })`);
  await d.until("the slow view", () => d.js(`document.querySelector(".slow-view") !== null`));
  r.slowThen = await d.look();
  await d.open(fx, "/m/late/view");
  r.lateFirst = await d.js(`document.querySelector(".axis-main .axis-state--loading") !== null`);
  await d.until("the late failure", () => d.has("This part of the app could not start."));
  r.reports = reports.splice(0);
  return r;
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
    for (const theme of ["dark", "light"]) result[theme] = await walk(win, theme, reports);
    // The per-call cancel in Chromium's realm (cancel-chromium-page.ts).
    await win.loadURL("about:blank");
    await win.loadFile(path.join(fixture, "cancel", "index.html"));
    for (let i = 0; i < 100 && !(await win.webContents.executeJavaScript("window.__axisCancelProbe !== undefined")); i++) await settle(100);
    result.cancel = await win.webContents.executeJavaScript("window.__axisCancelProbe");
  } catch (e) {
    result.error = String(e && e.stack ? e.stack : e);
  }
  process.stdout.write(`${MARKER}${JSON.stringify(result)}\n`);
  app.exit(0);
});
