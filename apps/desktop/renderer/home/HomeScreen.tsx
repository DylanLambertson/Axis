// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The home (OS-8 home v0): what needs the user, then each project with its workspaces, runs and workers, laid out from
// `homeViewOf` (@axis/shell-core). Every word on it comes from that model; daemon data reaches it only as the readers'
// cleaned names and branches, rendered as text nodes (React escapes them; no HTML or URL attribute is built from them).
// A part that could not be read says so, and a stale or shortened home says that first.

import { useId, type ReactNode } from "react";
import type { AxisHomeTone, AxisSection, IAxisHomeProject, IAxisHomeUnavailableText, IAxisHomeView, IAxisHomeWorkspace } from "@axis/shell-core";
import { Glyph, type GlyphKind } from "../components/Glyph.js";
import { Notice } from "../components/Notice.js";

const GLYPH: Readonly<Record<AxisHomeTone, GlyphKind>> = { run: "run", wait: "wait", warn: "warn", bad: "bad", ok: "ok", quiet: "quiet", idle: "idle" };

function Unavailable({ text }: { readonly text: string }) {
  return <p className="axis-home__unavailable">{text}</p>;
}

function sectionOf<T>(section: AxisSection<T>, unavailableText: string, render: (value: T) => ReactNode) {
  return section.state === "unavailable" ? <Unavailable text={unavailableText} /> : render(section.value);
}

function Workspace({ workspace }: { readonly workspace: IAxisHomeWorkspace }) {
  return (
    <li className="axis-home__workspace">
      <div className="axis-home__workspace-head">
        <span className="axis-home__workspace-name">{workspace.label}</span>
        <span className="axis-home__branch">{workspace.branchText}</span>
      </div>
      {(workspace.changesText !== undefined || workspace.syncText !== undefined) && (
        <p className="axis-home__meta">
          {workspace.changesText !== undefined && <span>{workspace.changesText}</span>}
          {workspace.syncText !== undefined && <span>{workspace.syncText}</span>}
        </p>
      )}
      {workspace.runs.length > 0 && (
        <ul className="axis-home__runs" aria-label="Runs">
          {workspace.runs.map((run) => (
            <li key={run.key} className="axis-home__run">
              <Glyph kind={GLYPH[run.tone]} />
              <span className="axis-home__run-kind">{run.kindText}</span>
              <span>{run.statusText}</span>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function Project({ project, unavailableText }: { readonly project: IAxisHomeProject; readonly unavailableText: IAxisHomeUnavailableText }) {
  // A generated id, not one built from the daemon's project id.
  const headingId = useId();
  return (
    <section className="axis-home__project" aria-labelledby={headingId}>
      <div className="axis-home__project-head">
        <h2 id={headingId} className="axis-home__project-name">
          {project.name}
        </h2>
        <span className={project.trusted ? "axis-tag" : "axis-tag axis-tag--warn"}>{project.trustText}</span>
      </div>
      {sectionOf(project.attention, unavailableText.attention, (items) =>
        items.length === 0 ? null : (
          <ul className="axis-home__attention" aria-label="Needs you">
            {items.map((item) => (
              <li key={item.kind} className="axis-home__attention-item">
                <Glyph kind={GLYPH[item.tone]} />
                <span>{item.text}</span>
              </li>
            ))}
          </ul>
        ),
      )}
      {project.workspaces.length > 0 && (
        <ul className="axis-home__workspaces" aria-label="Workspaces">
          {project.workspaces.map((w) => (
            <Workspace key={w.key} workspace={w} />
          ))}
        </ul>
      )}
      {sectionOf(project.workers, unavailableText.workers, (workers) =>
        workers.length === 0 ? null : (
          <ul className="axis-home__workers" aria-label="Workers">
            {workers.map((w) => (
              <li key={w.id} className="axis-home__worker">
                <span>{w.name}</span>
                <span className="axis-home__run-kind">{w.kindText}</span>
              </li>
            ))}
          </ul>
        ),
      )}
    </section>
  );
}

export function HomeScreen({ view }: { readonly view: IAxisHomeView }) {
  return (
    <div className="axis-home">
      {view.stale && <Notice notice={{ severity: "warning", text: view.staleText }} />}
      {view.truncatedProjects && <Notice notice={{ severity: "info", text: view.truncatedText }} />}
      <p className="axis-home__approvals">
        {view.pendingApprovals.state === "ok" ? view.pendingApprovals.value : view.unavailableText.approvals}
      </p>
      {view.composerRunsUnavailable && <Unavailable text={view.unavailableText.composerRuns} />}
      {view.projects.map((p) => (
        <Project key={p.id} project={p} unavailableText={view.unavailableText} />
      ))}
    </div>
  );
}
