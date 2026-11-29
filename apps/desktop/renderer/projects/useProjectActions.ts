// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The project actions on screen (OS-9): Add project, Trust to run and Stop trusting. The renderer decides nothing about
// trust: it asks main (the one bridge), shows main's closed outcome as a sentence from shell-core's table, and reloads
// the snapshot, whose rows alone say what is true afterwards. No state is set ahead of an answer.
//
// Trust and Stop trusting act on the project main has bound to this window, so each is two asks: `open` with the row's
// project id (one of the last snapshot's projects), then `trust` or `untrust`, sent only when `open` answered `opened`.
// Main checks the binding again before any dialog; the renderer's part is the order.

import { useMemo, useRef, useState } from "react";
import { ownProjectSentence, type AxisOwnProjectClient, type AxisOwnProjectResult, type IAxisSnapshot } from "@axis/shell-core";

export type ProjectAsk = "add" | "trust" | "untrust";

/** The ids of the projects in a snapshot: the only ids `open` may name. */
export const knownProjects = (snapshot: IAxisSnapshot | undefined): ReadonlySet<string> => new Set((snapshot?.projects ?? []).map((p) => p.id));

/** Runs one ask and answers the outcome the user hears. */
export async function runProjectAction(client: AxisOwnProjectClient, ask: ProjectAsk, projectId: string | undefined, known: ReadonlySet<string>): Promise<AxisOwnProjectResult> {
  if (ask === "add") return (await client.run("add")).outcome;
  if (projectId === undefined) return "refused";
  const opened = await client.run("open", projectId, known);
  if (opened.outcome !== "opened") return opened.outcome;
  return (await client.run(ask)).outcome;
}

export interface IProjectActions {
  readonly busy: boolean;
  /** The last outcome's sentence, shown and announced; undefined before the first, at each new start and after a route change. */
  readonly message: string | undefined;
  run(ask: ProjectAsk, projectId?: string): void;
}

/**
 * The actions' state, outside React so it is tested as is: one action at a time (a second click while one runs does
 * nothing), the message cleared at the start of each (so the same outcome twice is announced twice), the closed sentence
 * when it ends, then a reload of the snapshot. A failure anywhere ends as `unavailable`, never a stuck busy state; a client
 * that waited past its bound answers `no_answer`.
 */
export class ProjectActions implements IProjectActions {
  private running = false;
  private text: string | undefined;

  constructor(
    private readonly client: AxisOwnProjectClient,
    private readonly snapshot: () => IAxisSnapshot | undefined,
    private readonly reload: () => void,
    private readonly changed: () => void,
  ) {}

  get busy(): boolean {
    return this.running;
  }

  get message(): string | undefined {
    return this.text;
  }

  run(ask: ProjectAsk, projectId?: string): void {
    void this.ask(ask, projectId);
  }

  /** The same as `run`, answering when it has ended (for tests). */
  async ask(ask: ProjectAsk, projectId?: string): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.text = undefined;
    this.changed();
    let outcome: AxisOwnProjectResult;
    try {
      outcome = await runProjectAction(this.client, ask, projectId, knownProjects(this.snapshot()));
    } catch {
      outcome = "unavailable";
    }
    this.text = ownProjectSentence(outcome);
    this.running = false;
    this.changed();
    this.reload();
  }

  /** Forgets the last message (the route changed). */
  clear(): void {
    if (this.text === undefined) return;
    this.text = undefined;
    this.changed();
  }

  private route: string | undefined;

  /** Told the current route on every render: a new route forgets the last message, so the new page's title is spoken. */
  forRoute(route: string): void {
    if (this.route !== undefined && this.route !== route) this.text = undefined;
    this.route = route;
  }
}

/** What the live region says: nothing while an action runs, then its outcome, else the page's title. */
export function announcementOf(title: string, actions: IProjectActions | undefined): string {
  if (actions?.busy === true) return "";
  return actions?.message ?? title;
}

/** The actions for the screens, or undefined when there is no bridge (the production page before main serves it, a test). */
export function useProjectActions(client: AxisOwnProjectClient | undefined, snapshot: IAxisSnapshot | undefined, reload: () => void): ProjectActions | undefined {
  const [, setVersion] = useState(0);
  const latest = useRef({ snapshot, reload });
  latest.current = { snapshot, reload };
  return useMemo(
    () => (client === undefined ? undefined : new ProjectActions(client, () => latest.current.snapshot, () => latest.current.reload(), () => setVersion((v) => v + 1))),
    [client],
  );
}
