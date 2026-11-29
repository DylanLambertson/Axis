// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The renderer's daemon data (OS-8): the status and the latest snapshot of a client, read through shell-core's loader. One
// load at a time, the next one a poll interval after the last settled, and a status change read at once. Without a client
// (the production build until the connect path, OS-3.2b, gives it one) the daemon is `down` and there is no snapshot.

import { useEffect, useState } from "react";
import { AxisDaemonApi, AxisSnapshotLoader, isUsable, type AxisDaemonStatus, type IAxisDaemonClient, type IAxisSnapshot } from "@axis/shell-core";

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
    let loading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A load never settling (the client's own call timeouts bound it) would stop the polling; the client owns those bounds.
    const tick = async () => {
      timer = undefined;
      loading = true;
      const status = client.status;
      const snapshot = await loader.load(status);
      loading = false;
      if (!live) return;
      setData({ status, snapshot });
      timer = setTimeout(() => void tick(), pollMs);
    };
    // A status change never pairs a new status with an old snapshot: going down drops the snapshot, and coming back
    // starts a load at once (one at a time: a running load is left to finish).
    const listener = client.onDidChangeStatus((status) => {
      if (!isUsable(status)) {
        setData({ status, snapshot: undefined });
        return;
      }
      setData((d) => ({ ...d, status, snapshot: undefined }));
      if (!loading) {
        if (timer !== undefined) clearTimeout(timer);
        void tick();
      }
    });
    void tick();
    return () => {
      live = false;
      if (timer !== undefined) clearTimeout(timer);
      listener.dispose();
    };
  }, [client, pollMs]);
  return client === undefined ? { status: DOWN, snapshot: undefined } : data;
}
