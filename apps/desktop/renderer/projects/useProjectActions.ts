// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The project actions on screen (OS-9): Add project, Trust to run and Stop trusting. The renderer decides nothing about
// trust: it asks main (the one bridge), shows main's closed outcome as a sentence from shell-core's table, and reloads
// the snapshot, whose rows alone say what is true afterwards. No state is set ahead of an answer.
//
// Trust and Stop trusting act on the project main has bound to this window, so each is two asks: `open` with the row's
// project id (one of the last snapshot's projects), then `trust` or `untrust`, sent only when `open` answered `opened`.
// Main checks the binding again before any dialog; the renderer's part is the order.

import { useCallback, useState } from "react";
import { ownProjectSentence, type AxisOwnProjectClient, type AxisOwnProjectOutcome, type IAxisSnapshot } from "@axis/shell-core";

export type ProjectAsk = "add" | "trust" | "untrust";

/** The ids of the projects in a snapshot: the only ids `open` may name. */
export const knownProjects = (snapshot: IAxisSnapshot | undefined): ReadonlySet<string> => new Set((snapshot?.projects ?? []).map((p) => p.id));

/** Runs one ask and answers the outcome the user hears. */
export async function runProjectAction(client: AxisOwnProjectClient, ask: ProjectAsk, projectId: string | undefined, known: ReadonlySet<string>): Promise<AxisOwnProjectOutcome> {
  if (ask === "add") return (await client.run("add")).outcome;
  if (projectId === undefined) return "refused";
  const opened = await client.run("open", projectId, known);
  if (opened.outcome !== "opened") return opened.outcome;
  return (await client.run(ask)).outcome;
}

export interface IProjectActions {
  readonly busy: boolean;
  /** The last outcome's sentence, shown and announced; undefined before the first. */
  readonly message: string | undefined;
  run(ask: ProjectAsk, projectId?: string): void;
}

/** The actions, or undefined when there is no bridge (the production page before main serves it, a test) . */
export function useProjectActions(client: AxisOwnProjectClient | undefined, snapshot: IAxisSnapshot | undefined, reload: () => void): IProjectActions | undefined {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | undefined>(undefined);
  const run = useCallback(
    (ask: ProjectAsk, projectId?: string) => {
      if (client === undefined || busy) return;
      setBusy(true);
      void runProjectAction(client, ask, projectId, knownProjects(snapshot)).then((outcome) => {
        setMessage(ownProjectSentence(outcome));
        setBusy(false);
        reload();
      });
    },
    [client, busy, snapshot, reload],
  );
  return client === undefined ? undefined : { busy, message, run };
}
