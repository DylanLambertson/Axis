// Copyright (c) 2026 Dylan Lambertson. All rights reserved.

/**
 * Main's store of the audit anchor (ticket X1c, `docs/design/main-answers.md` section 3.1, `docs/packages/daemon.md` "Audit anchor").
 * The record is the text `axis.anchor/1 {"hash":"<64 hex>","seq":<n>}` encrypted with the OS-protected cipher (`safeStorage` in
 * the product) and kept in a file main owns, outside the daemon's data directory.
 *
 * `read()` says "absent" ONLY when the file does not exist and the cipher is a secure backend; every other failure (an insecure
 * or missing backend, an I/O error, a decrypt failure, a record that is not exactly the format) is `unavailable`, which main
 * answers with silence, so the host starts degraded instead of taking an unreadable record for a first start. Runs in main: the
 * cipher and the file are injected.
 */

export interface AnchorHead {
  readonly seq: number;
  readonly hash: string;
}

/**
 * The OS-backed cipher. `status` is `secure` only for a real OS key (never Linux `basic_text`, nor Chromium's fixed key). Each call
 * may answer synchronously (the Code OSS shell's) or asynchronously (the own shell's, over Electron's async safeStorage API). A
 * throw and a rejection are the same failure.
 */
export interface AnchorCipher {
  status(): "secure" | "insecure" | "unavailable" | Promise<"secure" | "insecure" | "unavailable">;
  encrypt(plain: string): Uint8Array | Promise<Uint8Array>;
  decrypt(data: Uint8Array): string | Promise<string>;
}

/** The record file. `read` returns `null` only when the file does not exist; `write` returns only once the bytes are durable. */
export interface AnchorFile {
  read(): Promise<Uint8Array | null>;
  write(data: Uint8Array): Promise<void>;
}

export const ANCHOR_UNAVAILABLE = ["insecure_backend", "read_failed", "decrypt_failed", "corrupt"] as const;
export type AnchorUnavailable = (typeof ANCHOR_UNAVAILABLE)[number];

export type AnchorRead =
  | { readonly kind: "anchor"; readonly head: AnchorHead }
  | { readonly kind: "absent" }
  | { readonly kind: "unavailable"; readonly reason: AnchorUnavailable };

export interface AnchorStore {
  read(): Promise<AnchorRead>;
  /** Encrypt and write durably. Throws (fixed text) when the backend is not secure or the write failed. */
  write(head: AnchorHead): Promise<void>;
}

export const ANCHOR_RECORD_TAG = "axis.anchor/1";
const HASH = /^[0-9a-f]{64}$/;
const RECORD = /^axis\.anchor\/1 \{"hash":"([0-9a-f]{64})","seq":([1-9][0-9]{0,15})\}$/;

export function isAnchorHead(v: unknown): v is AnchorHead {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return Object.keys(o).length === 2 && typeof o["hash"] === "string" && HASH.test(o["hash"]) && Number.isSafeInteger(o["seq"]) && (o["seq"] as number) >= 1;
}

/** The plain text of a record (canonical: keys sorted). */
export function anchorRecordText(head: AnchorHead): string {
  if (!isAnchorHead({ seq: head.seq, hash: head.hash })) throw new Error("bad anchor");
  return `${ANCHOR_RECORD_TAG} {"hash":"${head.hash}","seq":${head.seq}}`;
}

/** Parse a record's plain text strictly; anything else is `undefined`. */
export function parseAnchorRecord(text: string): AnchorHead | undefined {
  const m = RECORD.exec(text);
  if (m === null) return undefined;
  const seq = Number(m[2]);
  return Number.isSafeInteger(seq) ? { seq, hash: m[1] as string } : undefined;
}

/** The bound on the FIRST operation (the startup read: a keyring unlock prompt must still fit) and on every later one. */
export const ANCHOR_FIRST_BOUND_MS = 120_000;
export const ANCHOR_LATER_BOUND_MS = 30_000;

export interface AnchorStoreOptions {
  readonly timers?: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
  readonly firstBoundMs?: number;
  readonly laterBoundMs?: number;
}

const realTimers = { set: (fn: () => void, ms: number): unknown => setTimeout(fn, ms), clear: (h: unknown): void => clearTimeout(h as ReturnType<typeof setTimeout>) };

/**
 * Every read and write runs one at a time, in call order (each waits for the one before it to settle, whatever its outcome), so
 * an asynchronous cipher can never interleave a write's encrypt and file write with a read of the same file. Failures map to the
 * closed reasons only: nothing of the record, the ciphertext or the cipher's error is kept or reported.
 *
 * Each operation is BOUNDED (the first by `ANCHOR_FIRST_BOUND_MS`, so an unlock prompt fits; later ones by
 * `ANCHOR_LATER_BOUND_MS`): one that does not settle in time fails closed with the reason of the step it hung in (the status:
 * `insecure_backend`; the file read: `read_failed`; the decrypt: `decrypt_failed`; a write throws), and the queue moves on. An
 * operation that timed out is dead: a cipher call that answers later can never lead to a file write or a result. A write's file
 * write itself is never abandoned: once it starts, the bound stops and the queue holds until it settles, so a stalled disk can
 * delay the anchor but never let an older record land after a newer one.
 */
export function createAnchorStore(cipher: AnchorCipher, file: AnchorFile, options: AnchorStoreOptions = {}): AnchorStore {
  const timers = options.timers ?? realTimers;
  let first = true;
  let tail: Promise<unknown> = Promise.resolve();
  const serial = <T>(op: (commit: () => boolean, stage: (s: AnchorUnavailable) => void) => Promise<T>, onTimeout: (stage: AnchorUnavailable) => T | Promise<T>): Promise<T> => {
    const bound = first ? (options.firstBoundMs ?? ANCHOR_FIRST_BOUND_MS) : (options.laterBoundMs ?? ANCHOR_LATER_BOUND_MS);
    first = false;
    const run = tail.then(() => {
      let live = true;
      let stage: AnchorUnavailable = "insecure_backend";
      return new Promise<T>((resolve, reject) => {
        const timer = timers.set(() => {
          live = false;
          Promise.resolve()
            .then(() => onTimeout(stage))
            .then(resolve, reject);
        }, bound);
        // `commit`: the op is about to change the file. From here it is never abandoned: its bound stops and the queue holds until
        // it settles, so no later operation can run before (and then be overwritten by) its file write. False when the op already
        // timed out: it must then change nothing.
        const commit = (): boolean => {
          if (!live) return false;
          timers.clear(timer);
          return true;
        };
        op(commit, (s) => void (stage = s)).then(
          (v) => {
            if (!live) return;
            live = false;
            timers.clear(timer);
            resolve(v);
          },
          (e: unknown) => {
            if (!live) return;
            live = false;
            timers.clear(timer);
            reject(e);
          },
        );
      });
    });
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  const secure = async (): Promise<boolean> => {
    try {
      return (await cipher.status()) === "secure";
    } catch {
      return false;
    }
  };
  return {
    read: () =>
      serial(
        async (_alive, stage): Promise<AnchorRead> => {
          stage("insecure_backend");
          if (!(await secure())) return { kind: "unavailable", reason: "insecure_backend" };
          stage("read_failed");
          let data: Uint8Array | null;
          try {
            data = await file.read();
          } catch {
            return { kind: "unavailable", reason: "read_failed" };
          }
          if (data === null) return { kind: "absent" };
          stage("decrypt_failed");
          let text: unknown;
          try {
            text = await cipher.decrypt(data);
          } catch {
            return { kind: "unavailable", reason: "decrypt_failed" };
          }
          if (typeof text !== "string") return { kind: "unavailable", reason: "decrypt_failed" };
          const head = parseAnchorRecord(text);
          return head === undefined ? { kind: "unavailable", reason: "corrupt" } : { kind: "anchor", head };
        },
        (stage) => ({ kind: "unavailable", reason: stage }),
      ),
    write: (head: AnchorHead) =>
      serial(
        async (commit): Promise<void> => {
          if (!(await secure())) throw new Error("anchor backend not secure");
          let data: unknown;
          try {
            data = await cipher.encrypt(anchorRecordText(head));
          } catch {
            throw new Error("anchor encrypt failed"); // closed: the cipher's own error (and the record) are not carried
          }
          if (!(data instanceof Uint8Array)) throw new Error("anchor encrypt failed");
          // Timed out while encrypting: a newer operation may already have run, so nothing is written. Otherwise the write is
          // committed: its bound stops and the queue waits for the file write (a stalled disk holds the anchor, never reorders it).
          if (!commit()) return;
          await file.write(data);
        },
        () => {
          throw new Error("anchor write timed out");
        },
      ),
  };
}
