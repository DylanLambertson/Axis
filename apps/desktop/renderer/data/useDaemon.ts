// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The renderer's daemon data (OS-8): the status and the latest snapshot of a client, read through shell-core's loader. One
// load at a time, the next one a poll interval after the last settled, and a status change read at once. Without a client
// (the production build until the connect path, OS-3.2b, gives it one) the daemon is `down` and there is no snapshot.

import { useEffect, useState } from "react";
import { AxisDaemonApi, AxisSnapshotLoader, CancellationTokenSource, type AxisDaemonStatus, type IAxisDaemonClient, type IAxisSnapshot } from "@axis/shell-core";

/** How long after a load settles the next one starts. */
export const POLL_MS = 2_000;

const DOWN: AxisDaemonStatus = { kind: "down" };

export interface IDaemonData {
  readonly status: AxisDaemonStatus;
  readonly snapshot: IAxisSnapshot | undefined;
}

/**
 * Drives `publish` from `client` until the returned function is called. Every status change starts a new generation: its
 * own cancellation token and its own loader (so no snapshot, stale or not, crosses a connection), the previous token is
 * cancelled, the status is published at once with no snapshot, and a load that settles for an older generation is thrown
 * away and a load for the current one starts. Disposing cancels the token, so no request is sent after it.
 */
export function driveDaemonData(client: IAxisDaemonClient, publish: (data: IDaemonData) => void, pollMs: number = POLL_MS): () => void {
  let live = true;
  let loading = false;
  let gen = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel = new CancellationTokenSource();
  let loader = new AxisSnapshotLoader(new AxisDaemonApi(client, cancel.token));
  // A load never settling (the client's own call timeouts bound it) would stop the polling; the client owns those bounds.
  const tick = async (): Promise<void> => {
    timer = undefined;
    loading = true;
    const mine = gen;
    const status = client.status;
    const snapshot = await loader.load(status);
    loading = false;
    if (!live) return;
    if (mine !== gen) {
      // The status changed while this load ran: its answer belongs to no current connection.
      void tick();
      return;
    }
    publish({ status, snapshot });
    timer = setTimeout(() => void tick(), pollMs);
  };
  const listener = client.onDidChangeStatus((status) => {
    gen++;
    cancel.cancel();
    cancel.dispose();
    cancel = new CancellationTokenSource();
    loader = new AxisSnapshotLoader(new AxisDaemonApi(client, cancel.token));
    publish({ status, snapshot: undefined });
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
    cancel.cancel();
    cancel.dispose();
  };
}

export function useDaemon(client: IAxisDaemonClient | undefined, pollMs: number = POLL_MS): IDaemonData {
  const [data, setData] = useState<IDaemonData>({ status: client?.status ?? DOWN, snapshot: undefined });
  useEffect(() => (client === undefined ? undefined : driveDaemonData(client, setData, pollMs)), [client, pollMs]);
  return client === undefined ? { status: DOWN, snapshot: undefined } : data;
}
