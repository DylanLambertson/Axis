// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The renderer's daemon data (OS-8): the status and the latest snapshot of a client, read through shell-core's loader. One
// load at a time, the next one a poll interval after the last settled, and a status change read at once. Without a client
// (the production build until the connect path, OS-3.2b, gives it one) the daemon is `down` and there is no snapshot.

import { useEffect, useState } from "react";
import { AxisDaemonApi, AxisSnapshotLoader, type AxisDaemonStatus, type IAxisDaemonClient, type IAxisSnapshot } from "@axis/shell-core";

/** How long after a load settles the next one starts. */
export const POLL_MS = 2_000;

const DOWN: AxisDaemonStatus = { kind: "down" };

export interface IDaemonData {
  readonly status: AxisDaemonStatus;
  readonly snapshot: IAxisSnapshot | undefined;
}

export function useDaemon(client: IAxisDaemonClient | undefined, pollMs: number = POLL_MS): IDaemonData {
  const [data, setData] = useState<IDaemonData>({ status: client?.status ?? DOWN, snapshot: undefined });
  useEffect(() => {
    if (client === undefined) return undefined;
    const loader = new AxisSnapshotLoader(new AxisDaemonApi(client));
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      timer = undefined;
      const snapshot = await loader.load(client.status);
      if (!live) return;
      setData({ status: client.status, snapshot });
      timer = setTimeout(() => void tick(), pollMs);
    };
    const listener = client.onDidChangeStatus((status) => setData((d) => ({ ...d, status })));
    void tick();
    return () => {
      live = false;
      if (timer !== undefined) clearTimeout(timer);
      listener.dispose();
    };
  }, [client, pollMs]);
  return client === undefined ? { status: DOWN, snapshot: undefined } : data;
}
