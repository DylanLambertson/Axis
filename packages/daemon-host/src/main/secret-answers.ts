// Copyright (c) 2026 Dylan Lambertson. All rights reserved.

/**
 * Main's answers to the daemon's `secrets.*` requests (ticket PV-N0c-2, `docs/design/secret-broker-main.md` §2.2): ONE store per
 * app, over the cipher and the record folder main hands in. `startMainSeam` routes every `secrets.*` request here and every other
 * request to `createMainAnswers`, which stays window and anchor only.
 *
 * - **Start, bounded.** `start()` runs the store's own start (the folder check and the removal of leftover temporary files; it
 *   asks the cipher nothing) and resolves when that settles or after `SECRET_START_BOUND_MS`, whichever comes first, so a hung
 *   folder never holds the daemon's fork. The bound is the anchor's first-operation bound (`ANCHOR_FIRST_BOUND_MS`). Past it the
 *   start is reported once (`secret_start_timeout`) and keeps running; a `put` racing a cleanup that is still running then fails
 *   (`failed`, the "unknown" outcome the daemon reconciles), never lands a partial record.
 * - **Answers.** Each request is parsed again with its own schema, handed to the store as a fresh request without its
 *   `requestId`, and answered with ONE `secrets.result` carrying the same `requestId`. The answer is parsed with the exact schema
 *   the daemon reads it with: the parse builds a fresh object (no reference shared with the store or another answer, guarantee
 *   7), and a value the daemon would refuse is not sent (silence: the daemon's own timeout answers `backend_failed`).
 * - **Nothing leaks.** Events are closed names only (the store's, and the two below): never a name, a secret, a path or an
 *   exception's text.
 */
import type { OutboundMessage } from "../control/messages.js";
import { secretsRequestSchema, secretsResultSchema } from "../control/secrets-messages.js";
import { createSecretStore } from "./secret-store.js";
import type { SecretCipher, SecretEvent, SecretFiles, SecretRequest } from "./secret-store-types.js";

/** How long the store's start may hold the daemon's fork: the anchor's first-operation bound. */
export const SECRET_START_BOUND_MS = 120_000;

export type MainSecretsEvent = SecretEvent | "secret_start_timeout" | "secret_unanswered";

export interface MainSecretsOptions {
  readonly cipher: SecretCipher;
  readonly files: SecretFiles;
  readonly platform: string;
  readonly timers: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
  readonly onEvent?: (event: MainSecretsEvent) => void;
  /** Overrides for tests. */
  readonly startBoundMs?: number;
  readonly budgets?: { readonly slowMs?: number; readonly fastMs?: number };
}

export interface MainSecrets {
  /** The store's start, bounded by `SECRET_START_BOUND_MS`. Asked once; never rejects. */
  start(): Promise<void>;
  /** True when `message` is a `secrets.*` request (answered here, or dropped); false hands it on. Never throws. */
  onRequest(message: OutboundMessage, reply: (message: unknown) => void): boolean;
}

const SECRETS_TYPES: ReadonlySet<string> = new Set(["secrets.info", "secrets.put", "secrets.get", "secrets.meta", "secrets.remove", "secrets.list"]);

export function createMainSecrets(options: MainSecretsOptions): MainSecrets {
  const { timers } = options;
  const emit = (event: MainSecretsEvent): void => {
    try {
      options.onEvent?.(event);
    } catch {
      // a failing log is no failure of the store
    }
  };
  const store = createSecretStore({
    cipher: options.cipher,
    files: options.files,
    platform: options.platform,
    timers: { setTimeout: (fn, ms) => timers.set(fn, ms), clearTimeout: (h) => timers.clear(h) },
    onEvent: emit,
    ...(options.budgets === undefined ? {} : { budgets: options.budgets }),
  });
  const bound = options.startBoundMs ?? SECRET_START_BOUND_MS;
  let started: Promise<void> | undefined;

  const send = (reply: (message: unknown) => void, message: unknown): void => {
    try {
      reply(message);
    } catch {
      // a closed channel is no answer
    }
  };

  return {
    start(): Promise<void> {
      started ??= new Promise<void>((resolve) => {
        let done = false;
        const handle = timers.set(() => {
          if (done) return;
          done = true;
          emit("secret_start_timeout");
          resolve();
        }, bound);
        const end = (): void => {
          if (done) return;
          done = true;
          timers.clear(handle);
          resolve();
        };
        store.start().then(end, end);
      });
      return started;
    },
    onRequest(message, reply): boolean {
      let type: unknown;
      try {
        type = (message as { type?: unknown } | null)?.type;
      } catch {
        return false; // not a request this module can name: main's answers decide (and never throw either)
      }
      if (typeof type !== "string" || !SECRETS_TYPES.has(type)) return false;
      try {
        const parsed = secretsRequestSchema.safeParse(message);
        if (!parsed.success) {
          emit("secret_unanswered");
          return true;
        }
        const m = parsed.data;
        const request: SecretRequest =
          m.type === "secrets.put"
            ? { type: m.type, name: m.name, secret: m.secret, meta: { storedAt: m.meta.storedAt, backend: m.meta.backend, protection: m.meta.protection, weakConsent: m.meta.weakConsent, ...(m.meta.label === undefined ? {} : { label: m.meta.label }) } }
            : m.type === "secrets.get" || m.type === "secrets.meta" || m.type === "secrets.remove"
              ? { type: m.type, name: m.name }
              : { type: m.type };
        const requestId = m.requestId;
        void store.handle(request).then(
          (answer) => {
            const result = secretsResultSchema.safeParse(answer.ok ? { type: "secrets.result", requestId, ok: true, value: answer.value } : { type: "secrets.result", requestId, ok: false, error: answer.error });
            if (result.success) send(reply, result.data);
            else emit("secret_unanswered");
          },
          () => emit("secret_unanswered"),
        );
      } catch {
        emit("secret_unanswered");
      }
      return true;
    },
  };
}
