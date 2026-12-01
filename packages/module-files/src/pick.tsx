// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The files module's start page: the projects and their workspaces, each opening its tree. It reads the projects and
// worktrees lists through the module's context only; names are the core's cleaned text, shown as text nodes only (an
// accessible name points at that text by id; no daemon string is put in an attribute). A workspace with no id (the
// repository's own checkout) is not listed: the tree route opens a workspace by its id. A refused workspace list fails only
// its project's row; a refused page or row offers "Try again".
import { useEffect, useState } from "react";
import { DaemonError, type ModuleContext } from "@axis/shell-sdk";
import { TEXT, failureText } from "./text.js";

interface Project {
  readonly id: string;
  readonly name: string;
}
interface Workspace {
  readonly id?: string;
  readonly branch: string | null;
}
export interface PickRow {
  readonly project: Project;
  /** The project's workspaces, or the closed sentence when its list was refused (the other projects still show). */
  readonly workspaces: readonly { readonly id: string; readonly branch: string | null }[] | { readonly failed: string };
}
export type PickState = { readonly kind: "loading" } | { readonly kind: "failed"; readonly text: string } | { readonly kind: "ready"; readonly rows: readonly PickRow[] };

/** How many times, and how far apart, the start page asks again when it is told to slow down (Busy). */
export const PICK_RETRIES = 10;
export const PICK_RETRY_MS = 300;
/** The longest the start page keeps asking again in all: past it a Busy answer shows Busy (with Try again) at once. */
export const PICK_TOTAL_MS = 10_000;
const realWait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const realNow = () => performance.now();

/** One call, asked again on Busy (the core's or the daemon's request to slow down) while the page still wants it. */
async function paced<T>(ask: () => Promise<T>, live: () => boolean, wait: (ms: number) => Promise<void>, now: () => number, deadline: number): Promise<T> {
  for (let tries = 0; ; tries++) {
    try {
      return await ask();
    } catch (error) {
      if (!(error instanceof DaemonError) || error.code !== "E_BACKPRESSURE" || tries >= PICK_RETRIES || !live() || now() + PICK_RETRY_MS > deadline) throw error;
      await wait(PICK_RETRY_MS);
      if (!live()) throw error; // closed while it waited: ask nothing more
    }
  }
}

/**
 * The start page's data: the projects, then each project's workspaces, one list at a time. A call told to slow down (Busy:
 * the module's message budget, or the daemon at its limit) is asked again, PICK_RETRIES times PICK_RETRY_MS apart, so a long
 * list of projects loads every row instead of a run of Busy rows; all the asking again stops at PICK_TOTAL_MS, so a module
 * that keeps the budget spent leaves Busy rows (each with Try again), never a page loading for minutes. `live` says whether
 * the page still wants the answer; a page that closed takes nothing.
 */
export async function loadPick(ctx: Pick<ModuleContext, "daemon">, live: () => boolean = () => true, wait: (ms: number) => Promise<void> = realWait, now: () => number = realNow): Promise<PickState | undefined> {
  const deadline = now() + PICK_TOTAL_MS;
  let projects: readonly Project[];
  try {
    projects = (await paced(() => ctx.daemon.request("axis.projects/1", "list", {}), live, wait, now, deadline)) as readonly Project[];
  } catch (error) {
    return live() ? { kind: "failed", text: failureText(error) } : undefined;
  }
  const rows: PickRow[] = [];
  for (const project of projects) {
    if (!live()) return undefined;
    try {
      const all = (await paced(() => ctx.daemon.request("axis.worktrees/1", "list", { projectId: project.id }), live, wait, now, deadline)) as readonly Workspace[];
      rows.push({ project, workspaces: all.flatMap((w) => (typeof w.id === "string" ? [{ id: w.id, branch: w.branch }] : [])) });
    } catch (error) {
      rows.push({ project, workspaces: { failed: failureText(error) } });
    }
  }
  return live() ? { kind: "ready", rows } : undefined;
}

export function PickView({ ctx }: { readonly ctx: ModuleContext }) {
  const [state, setState] = useState<PickState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setState({ kind: "loading" });
    void loadPick(ctx, () => live).then((next) => next !== undefined && setState(next));
    return () => {
      live = false;
    };
  }, [ctx, attempt]);
  return <PickBody state={state} onOpen={(id) => ctx.router.open("tree", id)} onRetry={() => setAttempt((n) => n + 1)} />;
}

const retryButton = (onRetry: () => void) => (
  <button type="button" className="axis-btn" onClick={onRetry}>
    {TEXT.retry}
  </button>
);

/** The start page from its state alone. */
export function PickBody({ state, onOpen, onRetry }: { readonly state: PickState; readonly onOpen: (workspaceId: string) => void; readonly onRetry: () => void }) {
  if (state.kind === "loading")
    return (
      <p className="axis-files__state" role="status">
        {TEXT.loading}
      </p>
    );
  if (state.kind === "failed")
    return (
      <div className="axis-files">
        <p className="axis-files__state" role="status">
          {state.text}
        </p>
        <div className="axis-files__bar">{retryButton(onRetry)}</div>
      </div>
    );
  if (state.rows.length === 0) return <p className="axis-files__state">{TEXT.noProjects}</p>;
  return (
    <div className="axis-files">
      {state.rows.map(({ project, workspaces }, p) => (
        <section key={project.id} className="axis-files__project" aria-labelledby={`axis-files-p${p}`}>
          <h2 className="axis-files__project-name" id={`axis-files-p${p}`}>
            {project.name}
          </h2>
          {!Array.isArray(workspaces) ? (
            <div className="axis-files__bar">
              <p className="axis-files__state" role="status">
                {(workspaces as { readonly failed: string }).failed}
              </p>
              {retryButton(onRetry)}
            </div>
          ) : workspaces.length === 0 ? (
            <p className="axis-files__state">{TEXT.noWorkspaces}</p>
          ) : (
            <ul className="axis-files__list">
              {workspaces.map((w, i) => (
                <li key={w.id} className="axis-files__row">
                  <span className="axis-files__name" id={`axis-files-p${p}w${i}`}>
                    {w.branch ?? TEXT.workspace}
                  </span>
                  <button type="button" className="axis-btn axis-files__go" id={`axis-files-p${p}w${i}-open`} aria-labelledby={`axis-files-p${p}w${i}-open axis-files-p${p}w${i}`} onClick={() => onOpen(w.id)}>
                    {TEXT.open}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
    </div>
  );
}
