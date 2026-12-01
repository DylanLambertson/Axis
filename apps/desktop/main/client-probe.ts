// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The client smoke (OS-3.2b, smoke bundle only: AXIS_DESKTOP_SMOKE=client): the REAL main and the PRODUCTION renderer, with no
// probe script talking to the preload. It only reads what the page shows and kills the daemon child by exact pid:
// - the page connects by itself: the top bar says "Connected", the home reads the daemon (an empty data directory: no projects),
//   the files module's rail item is there and its start page reads the daemon through the module host;
// - a reload connects again;
// - a crash of the renderer ends the epoch: main posts window.gone and the daemon logs how many of that window's sessions it
//   closed (the host's `window.gone` log record, checked by the test on main's log);
// - the daemon killed once: the page reconnects to the restarted daemon, and the module item never leaves the rail meanwhile
//   (no blink while connecting);
// - the daemon killed until the supervisor stops it (crash loop): the page says the service crashed and the module item is
//   gone from the rail.

export const CLIENT_MARKER = "AXIS_DESKTOP_CLIENT";

/** What the page shows, read in the page: the activity line, the main region's text, the rail's labels. */
export const PAGE_STATE = `(() => ({
  mounted: document.documentElement.dataset.axisShell === "mounted",
  activity: (document.querySelector(".axis-top__activity") || {}).textContent || "",
  main: (document.querySelector(".axis-main") || {}).innerText || "",
  rail: [...document.querySelectorAll(".axis-rail__item")].map((b) => b.textContent.replace(/^\\W+/, "")),
}))()`;

interface PageState {
  readonly mounted: boolean;
  readonly activity: string;
  readonly main: string;
  readonly rail: readonly string[];
}

export interface ClientProbeContents {
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
  reload(): void;
  forcefullyCrashRenderer(): void;
  once(event: "did-finish-load", listener: () => void): unknown;
}

export interface ClientProbeDeps {
  readonly contents: ClientProbeContents;
  readonly daemonReady: () => boolean;
  readonly supervisorState: () => string;
  /** The daemon child's pid, from main's process list (a utility process named axis-daemon). */
  readonly daemonPid: () => number | undefined;
  readonly killPid: (pid: number) => void;
  readonly events: () => ReadonlyArray<Record<string, unknown>>;
  readonly wait: (ms: number) => Promise<void>;
}

export async function runClientProbe(deps: ClientProbeDeps): Promise<Record<string, unknown>> {
  const { contents, wait } = deps;
  const r: Record<string, unknown> = {};
  const state = async (): Promise<PageState> => (await contents.executeJavaScript(PAGE_STATE)) as PageState;
  const until = async (what: string, cond: (s: PageState) => boolean, ms: number): Promise<PageState> => {
    const end = Date.now() + ms;
    let s = await state();
    while (!cond(s) && Date.now() < end) {
      await wait(200);
      s = await state();
    }
    if (!cond(s)) throw new Error(`never: ${what} (${JSON.stringify(s).slice(0, 400)})`);
    return s;
  };
  const loaded = (): Promise<void> => new Promise<void>((resolve) => void contents.once("did-finish-load", () => resolve()));
  try {
    r.daemonReady = await (async () => {
      const end = Date.now() + 60_000;
      while (!deps.daemonReady() && Date.now() < end) await wait(200);
      return deps.daemonReady();
    })();
    r.connected = await until("Connected", (s) => s.mounted && s.activity === "Connected", 45_000);
    r.home = await until("the home read the daemon", (s) => /No projects yet/.test(s.main), 15_000);
    await contents.executeJavaScript(`location.hash = "#/m/files/pick"; true`);
    r.files = await until("the files start page read the daemon", (s) => /No projects yet\./.test(s.main), 15_000);
    // On a route (the URL now has a fragment): main still answers this page's project channel (the frame URL rule, OS-3.2b).
    // Main's answer goes on the page's private port, to the real bridge (no window message carries it: the private port
    // delivery), so the probe reads main's own record of the request: answered (`project_action`), not dropped as bad_frame.
    const beforeAction = deps.events().length;
    await contents.executeJavaScript(`window.axis.projectAction("route-probe-1", "status"); true`);
    const actionEvent = (): Record<string, unknown> | undefined => deps.events().slice(beforeAction).find((e) => e["kind"] === "ipc" && e["channel"] === "axis:projectAction");
    const actionEnd = Date.now() + 5_000;
    while (actionEvent() === undefined && Date.now() < actionEnd) await wait(100);
    const ev = actionEvent();
    r.projectOnRoute = ev === undefined ? "no_event" : ev["event"] === "project_action" ? "answered" : `${String(ev["event"])}:${String(ev["reason"])}`;
    r.urlOnRoute = await contents.executeJavaScript(`location.href`);
    // A reload: a new document connects again.
    const beforeReload = deps.events().length;
    const reloaded = loaded();
    contents.reload();
    await reloaded;
    r.reloadEpoch = deps.events().slice(beforeReload).find((e) => e["kind"] === "window_gone" && e["posted"] === true)?.["epoch"];
    r.afterReload = await until("Connected after a reload", (s) => s.activity === "Connected", 45_000);
    // A crash: the epoch ends; main posts window.gone; the reloaded document connects again.
    const before = deps.events().length;
    contents.forcefullyCrashRenderer();
    const end = Date.now() + 10_000;
    while (!deps.events().slice(before).some((e) => e["kind"] === "window_gone" && e["posted"] === true) && Date.now() < end) await wait(100);
    const crashGone = deps.events().slice(before).find((e) => e["kind"] === "window_gone" && e["posted"] === true);
    r.goneAfterCrash = crashGone !== undefined;
    r.crashEpoch = crashGone?.["epoch"];
    const again = loaded();
    contents.reload();
    await again;
    r.afterCrash = await until("Connected after a crash", (s) => s.activity === "Connected", 45_000);
    // The daemon killed once: the supervisor restarts it; the page reconnects and the module item stays in the rail.
    const pid = deps.daemonPid();
    r.daemonPid = pid !== undefined;
    if (pid !== undefined) deps.killPid(pid);
    const seen: PageState[] = [];
    const killEnd = Date.now() + 60_000;
    let s = await state();
    while (Date.now() < killEnd) {
      seen.push(s);
      if (seen.some((x) => x.activity !== "Connected") && s.activity === "Connected" && deps.daemonPid() !== pid) break;
      await wait(150);
      s = await state();
    }
    r.restart = { left: seen.some((x) => x.activity !== "Connected"), back: s.activity === "Connected", activities: [...new Set(seen.map((x) => x.activity))], railAlways: seen.every((x) => x.rail.includes("Files")) };
    // The daemon killed until the supervisor stops for good: the page says why, and the module item leaves the rail.
    for (let i = 0; i < 8 && deps.supervisorState() !== "failed"; i++) {
      const end2 = Date.now() + 40_000;
      while (deps.daemonPid() === undefined && deps.supervisorState() !== "failed" && Date.now() < end2) await wait(200);
      const p = deps.daemonPid();
      if (p !== undefined) deps.killPid(p);
      await wait(500);
    }
    r.supervisor = deps.supervisorState();
    r.stopped = await until("the stop said and the module item gone", (x) => !x.rail.includes("Files") && x.activity !== "Connected", 60_000);
  } catch (e) {
    r.error = String(e instanceof Error ? e.message : e);
  }
  r.events = deps.events();
  return r;
}
