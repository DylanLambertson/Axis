// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The files module's start page: the projects and their workspaces, each opening its tree. It reads the projects and
// worktrees lists through the module's context only; names are the core's cleaned text, shown as text nodes. A workspace
// with no id (the repository's own checkout) is not listed: the tree route opens a workspace by its id.
import { useEffect, useState } from "react";
import type { ModuleContext } from "@axis/shell-sdk";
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

export function PickView({ ctx }: { readonly ctx: ModuleContext }) {
  const [state, setState] = useState<PickState>({ kind: "loading" });
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const projects = (await ctx.daemon.request("axis.projects/1", "list", {})) as readonly Project[];
        const rows: PickRow[] = [];
        // One list at a time: the core lets a module have four calls in flight.
        for (const project of projects) {
          try {
            const all = (await ctx.daemon.request("axis.worktrees/1", "list", { projectId: project.id })) as readonly Workspace[];
            rows.push({ project, workspaces: all.flatMap((w) => (typeof w.id === "string" ? [{ id: w.id, branch: w.branch }] : [])) });
          } catch (error) {
            rows.push({ project, workspaces: { failed: failureText(error) } });
          }
          if (!live) return;
        }
        if (live) setState({ kind: "ready", rows });
      } catch (error) {
        if (live) setState({ kind: "failed", text: failureText(error) });
      }
    })();
    return () => {
      live = false;
    };
  }, [ctx]);
  return <PickBody state={state} onOpen={(id) => ctx.router.open("tree", id)} />;
}

/** The start page from its state alone. */
export function PickBody({ state, onOpen }: { readonly state: PickState; readonly onOpen: (workspaceId: string) => void }) {
  if (state.kind === "loading") return <p className="axis-files__state">{TEXT.loading}</p>;
  if (state.kind === "failed")
    return (
      <p className="axis-files__state" role="status">
        {state.text}
      </p>
    );
  if (state.rows.length === 0) return <p className="axis-files__state">{TEXT.noProjects}</p>;
  return (
    <div className="axis-files">
      {state.rows.map(({ project, workspaces }) => (
        <section key={project.id} className="axis-files__project" aria-label={project.name}>
          <h2 className="axis-files__project-name">{project.name}</h2>
          {!Array.isArray(workspaces) ? (
            <p className="axis-files__state" role="status">
              {(workspaces as { readonly failed: string }).failed}
            </p>
          ) : workspaces.length === 0 ? (
            <p className="axis-files__state">{TEXT.noWorkspaces}</p>
          ) : (
            <ul className="axis-files__list">
              {workspaces.map((w) => (
                <li key={w.id} className="axis-files__row">
                  <span>{w.branch ?? TEXT.workspace}</span>
                  <button type="button" className="axis-btn" onClick={() => onOpen(w.id)}>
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
