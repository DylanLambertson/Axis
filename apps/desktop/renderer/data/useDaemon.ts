// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The renderer's daemon data (OS-8): the status and the latest snapshot of a client, read through shell-core's loader. One
// load at a time, the next one a poll interval after the last settled, and a status change read at once. Without a client
// (the production build until the connect path, OS-3.2b, gives it one) the daemon is `down` and there is no snapshot.

import { useCallback, useEffect, useRef, useState } from "react";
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
 * away and a load for the current one starts. Disposing cancels the token, so no request is sent after it. `reload` reads
 * again now (after a project action), or right after the load in flight. A load that throws (the loader is built not to)
 * publishes nothing and the polling goes on.
 */
export function driveDaemonData(
  client: IAxisDaemonClient,
  publish: (data: IDaemonData) => void,
  pollMs: number = POLL_MS,
  makeLoader: (client: IAxisDaemonClient, token: CancellationTokenSource["token"]) => Pick<AxisSnapshotLoader, "load"> = (c, token) => new AxisSnapshotLoader(new AxisDaemonApi(c, token)),
): (() => void) & { readonly reload: () => void } {
  let live = true;
  let loading = false;
  let gen = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel = new CancellationTokenSource();
  let loader = makeLoader(client, cancel.token);
  let again = false;
  // A load never settling (the client's own call timeouts bound it) would stop the polling; the client owns those bounds.
  const tick = async (): Promise<void> => {
    timer = undefined;
    loading = true;
    const mine = gen;
    const status = client.status;
    let snapshot: IAxisSnapshot | undefined;
    try {
      snapshot = await loader.load(status);
    } catch {
      snapshot = undefined;
    } finally {
      loading = false;
    }
    if (!live) return;
    if (mine !== gen || again) {
      // The status changed while this load ran (its answer belongs to no current connection), or a reload was asked.
      again = false;
      void tick();
      return;
    }
    if (snapshot !== undefined) publish({ status, snapshot });
    timer = setTimeout(() => void tick(), pollMs);
  };
  const listener = client.onDidChangeStatus((status) => {
    gen++;
    cancel.cancel();
    cancel.dispose();
    cancel = new CancellationTokenSource();
    loader = makeLoader(client, cancel.token);
    publish({ status, snapshot: undefined });
    if (!loading) {
      if (timer !== undefined) clearTimeout(timer);
      void tick();
    }
  });
  void tick();
  const stop = (): void => {
    live = false;
    if (timer !== undefined) clearTimeout(timer);
    listener.dispose();
    cancel.cancel();
    cancel.dispose();
  };
  const reload = (): void => {
    if (!live) return;
    if (loading) {
      again = true;
      return;
    }
    if (timer !== undefined) clearTimeout(timer);
    void tick();
  };
  return Object.assign(stop, { reload });
}

/** The daemon's status and snapshot, and `reload` (a no-op without a client). */
export function useDaemon(client: IAxisDaemonClient | undefined, pollMs: number = POLL_MS): IDaemonData & { readonly reload: () => void } {
  const [data, setData] = useState<IDaemonData>({ status: client?.status ?? DOWN, snapshot: undefined });
  const reloadRef = useRef<() => void>(() => {});
  useEffect(() => {
    if (client === undefined) return undefined;
    const driver = driveDaemonData(client, setData, pollMs);
    reloadRef.current = driver.reload;
    return () => {
      reloadRef.current = () => {};
      driver();
    };
  }, [client, pollMs]);
  const reload = useCallback(() => reloadRef.current(), []);
  return client === undefined ? { status: DOWN, snapshot: undefined, reload } : { ...data, reload };
}
