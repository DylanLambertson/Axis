// Copyright (c) 2026 Dylan Lambertson. All rights reserved.

/**
 * Main's secret broker store (ticket PV-N0a, `docs/design/secret-broker.md` §3). Runs in main: the cipher (`safeStorage` in the
 * product), the record files, the timers and the clock are injected, and this file imports no `@axis/*` package and no Node
 * module. It answers the six `secrets.*` requests with a value or one closed error, and never puts a secret, a path or an
 * exception's text into an answer or an event.
 *
 * - **Records:** one file per entry, `<lower-case hex of the name's UTF-8>.v1`, holding strict JSON `{ v: 1, meta, ct }`; `ct` is
 *   the base64 of the cipher's output over the frame `axis.secret/1\n<name>\n<secret>`. A read requires the exact frame and the
 *   file's own name, so a record copied under another entry's name is `corrupt`.
 * - **The cipher is asynchronous** (`secret-broker-main.md` §2.1; `secret-readiness.ts`): one shared readiness per process (its
 *   status and, on Linux, a probe whose prefix decides protection), waited for OUTSIDE the running slots by `info`, `put` and
 *   `get` only; `meta`, `list` and `remove` never wait for it. Cipher calls run inside the operation's slot and keep its name
 *   until they settle; past the budget the operation starts no step it had not begun, but a started file write is awaited.
 * - **Weak backends store nothing** (§3.3): an unavailable cipher, a Linux `basic_text` or `unknown` backend, or a probe that is
 *   not `v11` refuses every `put`; every Linux put's own ciphertext must start with `v11` too. On read a hand-placed `v10` record
 *   is reported `none` (the vault then refuses it), unlike the anchor, which refuses one: kept on purpose (§4 guarantee 6). On
 *   macOS and Windows protection comes from the platform report, never from a prefix.
 * - **Bounds** (§3.4): `info` never queues behind file work and has its own fast budget. For the five file operations: one request per name
 *   at a time, the next for the same name queues behind it; at most 2 run at once (a hung one pins a thread of the libuv pool
 *   main shares), at most 4 wait, and at most 6 are outstanding in all (a timed-out operation that has not settled still counts),
 *   more answer `failed` at once. When every running slot is held by an overdue operation the broker is jammed: `secret_jammed`
 *   is reported once per episode. Each request's budget starts when it is accepted (60 s for `get` and `put` on macOS and Linux, where an
 *   unlock may prompt; 5 s otherwise): past it the answer is `failed` whether it was waiting (it leaves the queue) or running. A
 *   running operation keeps its name and its slot until it settles, so a late `put` can never land after a later request for
 *   the same name. **A `failed` answer to `put` means "unknown":** the record may still be written by the late operation; the
 *   daemon side (PV-N0c) reconciles by `get` or `remove` (`docs/design/secret-broker.md` §3.4).
 */

export type CipherBackend = "macos_keychain" | "windows_dpapi" | "gnome_libsecret" | "kwallet" | "kwallet5" | "kwallet6" | "basic_text" | "unknown";
export type Protection = "os_protected" | "none";

/**
 * The OS cipher, asynchronous only (docs/design/secret-broker-main.md §2.1): a call returns while the keyring works, so main's
 * budgets, `info` and other names keep running. A throw and a rejection are the same failure.
 */
export interface SecretCipher {
  /** `available` false when encryption cannot be used at all. On Linux `backend` is `getSelectedStorageBackend()` (any string). */
  status(): Promise<{ readonly available: boolean; readonly backend: string }>;
  encrypt(plain: string): Promise<Uint8Array>;
  /** `reencrypt`: the key was rotated; reported as one closed event, never acted on (a rewrite is a put nobody asked for). */
  decrypt(data: Uint8Array): Promise<{ readonly plain: string; readonly reencrypt?: boolean }>;
}

/** The record folder (`secret-files.ts`). Every method throws on anything unusual; the store turns a throw into a closed error. */
export interface SecretFiles {
  /** The folder is a real directory owned by the user, mode 0700, not a symlink; creates it when absent. Throws otherwise. */
  check(): Promise<void>;
  /** The bytes of `file`, or null when it does not exist. Throws for a symlink, a non-regular file, a wrong mode or an oversize file. */
  read(file: string): Promise<Uint8Array | null>;
  /** Durable atomic write of `file` (0600). */
  write(file: string, data: Uint8Array): Promise<void>;
  /** True when `file` was removed, false when it did not exist. */
  remove(file: string): Promise<boolean>;
  /** The names of the regular files in the folder. */
  names(): Promise<readonly string[]>;
  /** Remove leftover temporary files of interrupted writes; returns how many. */
  cleanup(): Promise<number>;
}

export interface SecretTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const SECRET_ERRORS = ["not_found", "refused", "corrupt", "failed"] as const;
export type SecretError = (typeof SECRET_ERRORS)[number];

export interface StoredMeta {
  readonly label?: string;
  readonly storedAt: number;
  readonly backend: string;
  readonly protection: string;
  readonly weakConsent: boolean;
}

export type SecretRequest =
  | { readonly type: "secrets.info" }
  | { readonly type: "secrets.put"; readonly name: string; readonly secret: string; readonly meta: StoredMeta }
  | { readonly type: "secrets.get"; readonly name: string }
  | { readonly type: "secrets.meta"; readonly name: string }
  | { readonly type: "secrets.remove"; readonly name: string }
  | { readonly type: "secrets.list" };

export type SecretValue =
  | { readonly op: "info"; readonly backend: CipherBackend; readonly protection: Protection; readonly available: boolean }
  | { readonly op: "put"; readonly landedOn: { readonly backend: CipherBackend; readonly protection: Protection } }
  | { readonly op: "get"; readonly secret: string; readonly meta: StoredMeta }
  | { readonly op: "meta"; readonly meta: StoredMeta }
  | { readonly op: "remove"; readonly removed: boolean }
  | { readonly op: "list"; readonly entries: ReadonlyArray<{ readonly name: string; readonly meta: StoredMeta }> };

export type SecretAnswer = { readonly ok: true; readonly value: SecretValue } | { readonly ok: false; readonly error: SecretError };

/** Closed event names only: never a name, a secret or a path. */
export type SecretEvent = "secret_reencrypt_advised" | "secret_refused_weak" | "secret_refused_elsewhere" | "secret_refused_prefix" | "secret_refused_full" | "secret_corrupt" | "secret_failed" | "secret_timeout" | "secret_overloaded" | "secret_jammed" | "secret_name_ignored";

export interface SecretStoreOptions {
  readonly cipher: SecretCipher;
  readonly files: SecretFiles;
  readonly platform: string;
  readonly timers: SecretTimers;
  readonly onEvent?: (event: SecretEvent) => void;
  /** Overrides for tests. */
  readonly budgets?: { readonly slowMs?: number; readonly fastMs?: number };
}

export interface SecretStore {
  /** At main's start, before the first request: check the folder and remove leftover temporary files. Never throws. */
  start(): Promise<void>;
  handle(request: SecretRequest): Promise<SecretAnswer>;
}

import { createReadiness, keyProtection, type Ready } from "./secret-readiness.js";
import { MAX_ENTRIES, MAX_RECORD_BYTES, Refusal, SECRET_FRAME_TAG, SECRET_RE, ascii, base64, cleanMeta, fileOf, nameOf, unbase64, utf8, validName } from "./secret-records.js";

export { MAX_ENTRIES, MAX_RECORD_BYTES, SECRET_FRAME_TAG, base64, fileOf, nameOf, unbase64, validName } from "./secret-records.js";

/**
 * File operations running at once. A hung file system operation pins one thread of libuv's pool, which main shares with all its
 * own file and crypto work (4 threads by default), so at most 2 may run: a jam of the broker can never take the whole pool.
 */
export const MAX_RUNNING = 2;
export const MAX_WAITING = 4;
/**
 * Running, waiting and timed-out operations that have not settled, together. With the running and waiting caps this is a fence
 * that cannot be reached alone (a timed-out operation keeps its running slot), kept so a change to either cap cannot open an
 * unbounded queue.
 */
export const MAX_OUTSTANDING = 6;
export const SLOW_BUDGET_MS = 60_000;
export const FAST_BUDGET_MS = 5_000;
export function createSecretStore(options: SecretStoreOptions): SecretStore {
  const { cipher, files, platform, timers } = options;
  const linux = platform === "linux";
  const slowMs = options.budgets?.slowMs ?? SLOW_BUDGET_MS;
  const fastMs = options.budgets?.fastMs ?? FAST_BUDGET_MS;
  const emit = (e: SecretEvent): void => {
    try {
      options.onEvent?.(e);
    } catch {
      // an event sink never changes an answer
    }
  };

  /** The one shared readiness (secret-readiness.ts); while it is pending, nothing is strong. */
  const readiness = createReadiness(cipher, platform);
  const PENDING: Ready = Object.freeze({ backend: "unknown", protection: "none", available: false, strong: false });
  const now = (): Ready => readiness.settled() ?? PENDING;

  /** Linux only: what the ciphertext says about its key. A record under neither prefix is corrupt. */
  const prefixProtection = (ct: Uint8Array): Protection => {
    const p = keyProtection(ct);
    if (p === null) throw new Refusal("corrupt", "secret_corrupt");
    return p;
  };

  const parseRecord = (bytes: Uint8Array): { meta: StoredMeta; ct: Uint8Array } => {
    let v: unknown;
    try {
      v = JSON.parse(ascii(bytes));
    } catch (e) {
      if (e instanceof Refusal) throw e;
      throw new Refusal("corrupt", "secret_corrupt");
    }
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Refusal("corrupt", "secret_corrupt");
    const o = v as Record<string, unknown>;
    if (Object.keys(o).length !== 3 || o["v"] !== 1 || typeof o["ct"] !== "string") throw new Refusal("corrupt", "secret_corrupt");
    const meta = cleanMeta(o["meta"]);
    const ct = unbase64(o["ct"]);
    if (meta === null || ct === null || ct.length === 0) throw new Refusal("corrupt", "secret_corrupt");
    return { meta, ct };
  };

  /**
   * The protection to report for a stored record: from the prefix on Linux; elsewhere from the platform once readiness settled,
   * and the record's own (only a strong put writes one) while it is pending, so a healthy keychain entry never reads `none`
   * merely because the first status is still on its way. A file-only path never starts the readiness.
   */
  const reported = (meta: StoredMeta, ct: Uint8Array): StoredMeta => ({ ...meta, protection: linux ? prefixProtection(ct) : (readiness.peek()?.protection ?? meta.protection) });

  const readRecord = async (name: string): Promise<{ meta: StoredMeta; ct: Uint8Array } | null> => {
    await files.check();
    const bytes = await files.read(fileOf(name));
    if (bytes === null) return null;
    if (bytes.length === 0 || bytes.length > MAX_RECORD_BYTES) throw new Refusal("corrupt", "secret_corrupt");
    return parseRecord(bytes);
  };

  let newPuts = 0;

  /** `overdue()`: this request's budget passed. A step not yet begun is then never started (no write after a late encrypt). */
  const run = async (r: SecretRequest, overdue: () => boolean): Promise<SecretValue> => {
    switch (r.type) {
      case "secrets.info":
        throw new Refusal("failed"); // never reached: `info` is answered from readiness in `handle`, outside the slots
      case "secrets.put": {
        const n = now();
        if (!n.strong) throw new Refusal("refused", "secret_refused_weak");
        const step = (): void => {
          if (overdue()) throw new Refusal("failed"); // already answered `failed`: no step that has not begun is started
        };
        // The vault decided where the write lands; a write elsewhere is refused, never made (the SecretBackend contract).
        if (r.meta.backend !== n.backend || r.meta.protection !== n.protection) throw new Refusal("refused", "secret_refused_elsewhere");
        let ct: Uint8Array;
        try {
          ct = await cipher.encrypt(`${SECRET_FRAME_TAG}\n${r.name}\n${r.secret}`);
        } catch {
          throw new Refusal("failed", "secret_failed");
        }
        step(); // the late ciphertext is dropped: no file call follows
        if (!(ct instanceof Uint8Array) || ct.length === 0) throw new Refusal("failed", "secret_failed");
        // Every put checks its OWN ciphertext, whatever readiness said: a Linux write is only ever under the keyring's key.
        if (linux && keyProtection(ct) !== "os_protected") throw new Refusal("refused", "secret_refused_prefix");
        await files.check();
        step();
        const record = utf8(JSON.stringify({ v: 1, meta: r.meta, ct: base64(ct) }));
        if (record.length > MAX_RECORD_BYTES) throw new Refusal("failed", "secret_failed");
        const existing = await files.read(fileOf(r.name));
        step();
        // A started file write is never abandoned: it is awaited under its name and slot, and its late result still counts.
        if (existing !== null) {
          await files.write(fileOf(r.name), record);
        } else {
          // A new entry is reserved before the count is read, so concurrent new puts cannot together pass the cap.
          newPuts += 1;
          try {
            const count = (await files.names()).filter((f) => nameOf(f) !== null).length;
            if (count + newPuts > MAX_ENTRIES) throw new Refusal("refused", "secret_refused_full");
            step();
            await files.write(fileOf(r.name), record);
          } finally {
            newPuts -= 1;
          }
        }
        return { op: "put", landedOn: { backend: n.backend, protection: n.protection } };
      }
      case "secrets.get": {
        const rec = await readRecord(r.name);
        if (overdue()) throw new Refusal("failed"); // already answered: no keyring call (no prompt) for it
        if (rec === null) throw new Refusal("not_found");
        const meta = reported(rec.meta, rec.ct);
        let plain: string;
        try {
          const d = await cipher.decrypt(rec.ct);
          if (d?.reencrypt === true) emit("secret_reencrypt_advised");
          plain = d?.plain as string;
        } catch {
          throw new Refusal("failed", "secret_failed");
        }
        if (overdue()) throw new Refusal("failed"); // a late plaintext is dropped
        const head = `${SECRET_FRAME_TAG}\n${r.name}\n`;
        const secret = typeof plain === "string" && plain.startsWith(head) ? plain.slice(head.length) : "";
        if (!SECRET_RE.test(secret)) throw new Refusal("corrupt", "secret_corrupt");
        return { op: "get", secret, meta };
      }
      case "secrets.meta": {
        const rec = await readRecord(r.name);
        if (rec === null) throw new Refusal("not_found");
        return { op: "meta", meta: reported(rec.meta, rec.ct) };
      }
      case "secrets.remove": {
        await files.check();
        return { op: "remove", removed: await files.remove(fileOf(r.name)) };
      }
      case "secrets.list": {
        await files.check();
        const entries: Array<{ name: string; meta: StoredMeta }> = [];
        for (const f of await files.names()) {
          const name = nameOf(f);
          if (name === null) {
            if (/\.v1$/.test(f)) emit("secret_name_ignored");
            continue;
          }
          if (entries.length >= MAX_ENTRIES) break;
          const rec = await readRecord(name).catch(() => null);
          if (rec === null) {
            emit("secret_name_ignored");
            continue;
          }
          try {
            entries.push({ name, meta: reported(rec.meta, rec.ct) });
          } catch {
            emit("secret_name_ignored");
          }
        }
        return { op: "list", entries };
      }
    }
  };

  // ---- bounds ----------------------------------------------------------------------------------------------------------
  const busyNames = new Set<string>();
  let running = 0;
  let outstanding = 0;
  const waiting: Array<{ key: string; seq: number; start: () => void }> = [];
  /** Arrival order: within one name, requests run in this order across the readiness wait and the queue. */
  let arrivals = 0;

  const keyOf = (r: SecretRequest): string => ("name" in r ? `n:${r.name}` : `*:${r.type}`);
  /**
   * Names held by requests still waiting for readiness: a later request for the same name (a file-only one too) queues behind
   * them, so per-name order holds across both waits, as for a running operation.
   */
  const readyHeld = new Map<string, Set<number>>();
  const hold = (key: string, seq: number): void => {
    const s = readyHeld.get(key) ?? new Set<number>();
    s.add(seq);
    readyHeld.set(key, s);
  };
  const unhold = (key: string, seq: number): void => {
    const s = readyHeld.get(key);
    s?.delete(seq);
    if (s !== undefined && s.size === 0) readyHeld.delete(key);
  };
  /** An EARLIER request for the same name still waiting for readiness blocks this one; a later one never does. */
  const heldBefore = (key: string, seq: number): boolean => [...(readyHeld.get(key) ?? [])].some((h) => h < seq);
  const canStart = (key: string, seq: number): boolean => running < MAX_RUNNING && !busyNames.has(key) && !heldBefore(key, seq);
  const pump = (): void => {
    for (let i = 0; i < waiting.length; i++) {
      const w = waiting[i] as { key: string; seq: number; start: () => void };
      if (canStart(w.key, w.seq)) {
        waiting.splice(i, 1);
        i -= 1;
        w.start();
      }
    }
  };

  // A jam: every running slot is held by an operation past its budget. Reported once per episode; a settle ends it.
  let overdueRunning = 0;
  let jammed = false;
  const noteOverdue = (): void => {
    overdueRunning += 1;
    if (overdueRunning >= MAX_RUNNING && !jammed) {
      jammed = true;
      emit("secret_jammed");
    }
  };
  const settleOverdue = (): void => {
    overdueRunning -= 1;
    if (overdueRunning < MAX_RUNNING) jammed = false;
  };

  const budgetOf = (r: SecretRequest): number => ((r.type === "secrets.get" || r.type === "secrets.put") && (platform === "darwin" || platform === "linux") ? slowMs : fastMs);

  /** Runs `r` now; `finish` answers at most once; the slot and the name are held until the operation settles. */
  const execute = (r: SecretRequest, key: string, finish: (a: SecretAnswer) => void, settled: () => void, overdue: () => boolean): void => {
    running += 1;
    busyNames.add(key);
    run(r, overdue)
      .then((value) => finish({ ok: true, value }))
      .catch((e: unknown) => {
        if (e instanceof Refusal) {
          if (e.event !== undefined) emit(e.event);
          finish({ ok: false, error: e.code });
        } else {
          emit("secret_failed");
          finish({ ok: false, error: "failed" });
        }
      })
      .finally(() => {
        running -= 1;
        busyNames.delete(key);
        settled();
        pump();
      });
  };

  return {
    async start(): Promise<void> {
      try {
        await files.check();
        await files.cleanup();
      } catch {
        emit("secret_failed");
      }
    },
    handle(request: SecretRequest): Promise<SecretAnswer> {
      if (typeof request !== "object" || request === null) return Promise.resolve({ ok: false, error: "failed" });
      const isInfo = request.type === "secrets.info";
      if (!isInfo && "name" in request && !validName(request.name)) return Promise.resolve({ ok: false, error: "failed" });
      let cleaned: StoredMeta | null = null;
      if (request.type === "secrets.put") {
        cleaned = cleanMeta(request.meta);
        if (cleaned === null || typeof request.secret !== "string" || !SECRET_RE.test(request.secret)) return Promise.resolve({ ok: false, error: "failed" });
      }
      // Run the validated copy: a put stores the cleaned metadata, never the caller's object.
      const r: SecretRequest = request.type === "secrets.put" && cleaned !== null ? { type: "secrets.put", name: request.name, secret: request.secret, meta: cleaned } : request;
      // `info`, `put` and `get` need the cipher's readiness and wait for it OUTSIDE the running slots; `meta`, `list` and `remove`
      // never wait for it, so they stay served while it hangs (secret-broker-main.md §2.1, RR-107).
      const needsReady = isInfo || r.type === "secrets.put" || r.type === "secrets.get";
      return new Promise<SecretAnswer>((resolve) => {
        let answered = false;
        let phase: "ready" | "queued" | "running" = "ready";
        let overdue = false;
        const finish = (a: SecretAnswer): void => {
          if (answered) return;
          answered = true;
          timers.clearTimeout(timer);
          resolve(a);
        };
        const key = keyOf(r);
        const seq = ++arrivals;
        const entry = {
          key,
          seq,
          start: () => {
            phase = "running";
            execute(r, key, finish, () => {
              outstanding -= 1;
              if (overdue) settleOverdue();
            }, () => overdue);
          },
        };
        // The budget starts at accept, whether the request waits for readiness, waits in the queue or runs. Past it: a readiness
        // waiter leaves its set, a queued request leaves the queue, a running one keeps its slot until it settles (and counts
        // towards a jam).
        const timer = timers.setTimeout(() => {
          if (phase === "ready") {
            readiness.leave(wake);
            if (named) unhold(key, seq);
            pump(); // a request queued behind this name may start now
          } else {
            const at = waiting.indexOf(entry);
            if (at >= 0) {
              waiting.splice(at, 1);
              outstanding -= 1;
            } else if (phase === "running") {
              overdue = true;
              noteOverdue();
            }
          }
          emit("secret_timeout");
          finish({ ok: false, error: "failed" });
        }, budgetOf(r)); // `info` is never a get or put: its own fast budget
        const admit = (): void => {
          if (isInfo) {
            // Answered from readiness alone: no file, never queued, so the daemon can learn that storage is unavailable even
            // while the broker is jammed.
            const n = now();
            finish({ ok: true, value: { op: "info", backend: n.backend, protection: n.protection, available: n.available } });
            return;
          }
          // Per name, arrival order holds across the readiness wait and the queue: a request runs now only when no earlier one for
          // its name runs, waits for readiness or is queued; else it is queued before the later ones.
          const runsNow = canStart(key, seq) && !waiting.some((w) => w.key === key && w.seq < seq);
          if (outstanding >= MAX_OUTSTANDING || (!runsNow && waiting.length >= MAX_WAITING)) {
            emit("secret_overloaded");
            finish({ ok: false, error: "failed" });
            pump();
            return;
          }
          outstanding += 1;
          phase = "queued";
          if (runsNow) entry.start();
          else {
            const later = waiting.findIndex((w) => w.key === key && w.seq > seq);
            waiting.splice(later < 0 ? waiting.length : later, 0, entry);
          }
        };
        const named = "name" in r;
        function wake(): void {
          if (answered) return;
          if (named) unhold(key, seq);
          admit();
        }
        if (!needsReady) admit();
        else {
          // Held BEFORE joining: a settled readiness wakes this request synchronously inside `join`, which releases the hold.
          if (named) hold(key, seq);
          if (!readiness.join(wake)) {
            if (named) unhold(key, seq);
            emit("secret_overloaded");
            finish({ ok: false, error: "failed" });
          }
        }
      });
    },
  };
}
