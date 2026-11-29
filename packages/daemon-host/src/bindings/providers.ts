// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
import { secretForms, type AuditSink, type Redactor } from "@axis/audit";
import { createAnthropicAdapter, type AnthropicLimits, type FetchLike, type KeyPurpose, type Pricing } from "@axis/anthropic";
import type { ProviderCredential } from "@axis/protocol";
import { ProviderError, guardProvider, type GenerateRequest, type GenerateResult, type GuardLimits, type GuardedProvider, type ModelInfo, type RunOptions, type StreamEvent } from "@axis/providers";
import { VaultError, createVault, type ConnectionVault, type SecretBackend } from "@axis/vault";
import { KEY_RULE, MAX_KEY_FORM_CHARS, holdsRegisteredSecret, providerRedactor } from "./provider-redactor.js";
import type { BrokerSecretBackend } from "../secrets-backend.js";

export type { FetchLike, Pricing, SecretBackend };

/**
 * The broker backend as the vault's `SecretBackend` (PV-N0c-1). This binding may import the vault and the backend may not, so
 * the assignment lives here: the build fails when the backend's structural type stops fitting the vault's (review n0c1-2a SF-2).
 */
export const asVaultBackend = (backend: BrokerSecretBackend): SecretBackend => backend;

/**
 * The network providers and the connection vault (docs/design/composer-runtime.md ticket C6). This is the ONLY file that
 * imports `@axis/anthropic`, and one of the two that import `@axis/vault`, with the integrations binding (ADR 0009
 * decision 5; `daemon-host.md` 2.1; `test/packages/imports.test.mjs`, and the staging scan's `RESTRICTED_MODULES`). It hands the agent binding guarded providers and nothing of the vault.
 *
 * - **The key (PRV-2).** Read from the vault once per provider request, immediately before it (the adapter's `apiKey`), and
 *   never kept by this binding, a run row, an event or an error. It is registered with the host redactor before the adapter
 *   sees it, so an echo of it anywhere the host writes (logs, audit, stored activity, errors) is redacted. A vault that is
 *   locked, failing or has no key fails the request closed (`authentication`, `no_credential`; the run ends
 *   `PROVIDER_AUTHENTICATION`); there is no other source of a key and no fallback provider (PRV-4).
 * - **Audit (DMN-5).** Every read is a `provider.credential` row (purpose and outcome, never the key). A read whose row
 *   cannot be written is refused: the key is never used unaudited.
 * - **The response.** It must be from the model asked for (a `message_start` or result naming another fails
 *   `invalid_response` / `model_mismatch`), and it must not hold a key the vault has handed out (`credential_echo`): an
 *   echo would reach the live activity, a tool call or a file. Usage is settled by the guard before these checks, so the
 *   run budget counts the request either way.
 * - **Model list (C5 SF-1).** `axis.providers/1.list` never asks a network adapter; the list a run start fetched (the start
 *   is the approved path) is recorded here and shown until the next start fetches it again. A failed fetch clears it.
 * - **PRV-1.** `credential()` shows where the key is stored and whether a store would be allowed, from the local backend.
 */

export interface AnthropicConnectionOptions {
  /** The vault connection name the key is stored under (`NAME_RE`). */
  readonly connectionId: string;
  /** The OS-backed secret storage (the main process's secret broker, ADR 0003 D1.6). Tests pass a fake. */
  readonly backend: SecretBackend;
  /**
   * Default: Node's global `fetch`, which the production composition always uses (`ComposeOptions.composer.anthropic`
   * has no such field: `anthropic-adapter.md` 7.1, review c6 N5). Tests of the binding pass one that reaches a local mock.
   */
  readonly fetch?: FetchLike;
  readonly pricing?: (model: string) => Pricing | undefined;
  /**
   * The vault's policy under the secret broker (PV-N0c-1, `compose-secrets.ts`): `refuse` (no weak store, and provider reveals
   * gated on the entry's own metadata, `weak_entry`) with the rollback of a timed-out `put` raised to 65 s. Default: `consent`.
   */
  readonly vault?: { readonly weakPolicy: "refuse"; readonly rollbackTimeoutMs: number };
  /** Wire caps (`@axis/anthropic` `DEFAULT_LIMITS`): body, event and line bytes, event counts, JSON depth. */
  readonly limits?: Partial<AnthropicLimits>;
  /** The guard's request and idle timeouts and stream limits (`@axis/providers` defaults). */
  readonly guardLimits?: GuardLimits;
}

export interface ProvidersBindingDeps {
  /** The host's redactor: every key read is registered with it before use. */
  readonly redactor: Redactor;
  readonly audit: AuditSink;
  /**
   * TEST ONLY (never set by the composition, a pinned test; review n0c1-b S1): the binding's own vault's `store` and the outcomes
   * of its change events, so a test proves the vault USES the wiring's rollback timeout. Nothing in production stores here.
   */
  readonly observeVault?: (seam: { readonly store: (connectionId: string, secret: string) => Promise<unknown>; readonly outcomes: readonly string[] }) => void;
  readonly anthropic?: AnthropicConnectionOptions;
}

export interface ProvidersBinding {
  /** The network providers, guarded (none without a connection). */
  readonly providers: readonly GuardedProvider[];
  /** The model list a run start last fetched for a connection (C5 `cachedModels`). */
  cachedModels(connectionId: string): readonly ModelInfo[] | undefined;
  /** Where a connection's key is stored (PRV-1); undefined for a connection this binding does not hold. */
  credential(connectionId: string, signal: AbortSignal): Promise<ProviderCredential | undefined>;
  /**
   * The startup reveal (secret-broker.md §3.5): every stored provider entry once with `validate_connection`, one after the
   * other, each audited and its key registered with the redactor before anything else may use it. Integration entries are
   * skipped. A failure is that entry's only (audited); nothing is retried. Never throws.
   */
  validateStored(signal?: AbortSignal): Promise<{ readonly listed: boolean; readonly validated: number; readonly failed: number }>;
}

/**
 * How long a provider request waits for a running startup reveal (secret-broker.md §3.5, review n0c1-b S3): the redactor then
 * knows every stored key before the first request is sent. Past it the request goes on: its own key is registered before use
 * anyway, and a hung broker fails that request's own read; the gap left is another stored key echoing in that first output.
 */
export const STARTUP_WAIT_MS = 10_000;

/** Audit payload keys of the vault reads (DMN-5): why the key was read and what came of it (`ok`, `unusable` or the vault's code). Never the key. */
export const PROVIDERS_PAYLOAD_ALLOWLIST: Readonly<Record<string, readonly string[]>> = Object.freeze({ "provider.credential": Object.freeze(["purpose", "outcome"]) });

/** Every string a tool call's input holds, keys included, parsed (not as JSON text, which would escape a key's quotes). */
function* stringsOf(value: unknown): Generator<string> {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === "string") yield v;
    else if (Array.isArray(v)) stack.push(...v);
    else if (typeof v === "object" && v !== null) {
      for (const [k, x] of Object.entries(v)) {
        yield k;
        stack.push(x);
      }
    }
  }
}

/** Text released by the stream check at a time, past the `MAX_KEY_FORM_CHARS` it always holds back. */
const RELEASE_CHARS = 4_096;

/**
 * A guarded provider whose answers must come from the model asked for and must not carry a key the vault handed out
 * (`leaks`: any form the host redactor knows). The guard has already settled the request's usage, so a refused answer
 * is still counted by the budget.
 *
 * A stream is held back by `MAX_KEY_FORM_CHARS` characters of delta text (review c6 N1): an event is yielded only once
 * that much text after it has been checked together with it, so no part of a key is released before the whole key is
 * seen. A block's end releases the rest of it after a last check. The composer itself uses `generate`.
 */
function pinned(g: GuardedProvider, leaks: (text: string) => boolean, onModels: (models: readonly ModelInfo[] | undefined) => void): GuardedProvider {
  const mismatch = (): ProviderError => new ProviderError("invalid_response", { reason: "model_mismatch" });
  const echo = (): ProviderError => new ProviderError("invalid_response", { reason: "credential_echo" });
  const checkResult = (request: GenerateRequest, result: GenerateResult): GenerateResult => {
    if (result.model !== request.model) throw mismatch();
    for (const block of result.content) {
      const texts = block.type === "text" ? [block.text] : [block.name, ...stringsOf(block.input)];
      if (texts.some(leaks)) throw echo();
    }
    return result;
  };
  const out: GuardedProvider = {
    descriptor: g.descriptor,
    async listModels(opts) {
      try {
        const models = await g.listModels(opts);
        onModels(models);
        return models;
      } catch (e) {
        onModels(undefined);
        throw e;
      }
    },
    getCapabilities: (model, opts) => g.getCapabilities(model, opts),
    validateConnection: (opts) => g.validateConnection(opts),
    countTokens: (request, run) => g.countTokens(request, run),
    generate: async (request: GenerateRequest, run: RunOptions) => checkResult(request, await g.generate(request, run)),
    stream(request: GenerateRequest, run: RunOptions): AsyncIterable<StreamEvent> {
      return {
        async *[Symbol.asyncIterator]() {
          const held: { readonly ev: StreamEvent; readonly text: string }[] = [];
          let pending = ""; // the delta text of `held`, in order
          let released = ""; // the last MAX_KEY_FORM_CHARS characters of released text of the current block
          const check = (): void => {
            if (leaks(released + pending)) throw echo();
          };
          for await (const ev of g.stream(request, run)) {
            if (ev.type === "message_start" && ev.model !== request.model) throw mismatch();
            const text = ev.type === "content_block_delta" ? (ev.delta.type === "text" ? ev.delta.text : ev.delta.partialJson) : "";
            held.push({ ev, text });
            pending += text;
            const end = ev.type === "content_block_stop" || ev.type === "message_stop";
            if (!end && pending.length < MAX_KEY_FORM_CHARS + RELEASE_CHARS) continue;
            check();
            // Release what has at least MAX_KEY_FORM_CHARS of checked text after it; at a block's end, everything.
            while (held.length > 0) {
              const first = held[0] as (typeof held)[number];
              if (!end && pending.length - first.text.length < MAX_KEY_FORM_CHARS) break;
              held.shift();
              pending = pending.slice(first.text.length);
              released = (released + first.text).slice(-MAX_KEY_FORM_CHARS);
              yield first.ev;
            }
            if (end) released = "";
          }
          check();
          for (const h of held) yield h.ev;
        },
      };
    },
  };
  return Object.freeze(out);
}

/**
 * The connection as the production composition may configure it: the name, the secret backend and pricing, copied field
 * by field, so no caller can hand the daemon its own `fetch` or looser wire caps (review c6 N5).
 */
export function productionConnection(o: Pick<AnthropicConnectionOptions, "connectionId" | "backend" | "pricing" | "vault"> | undefined): { anthropic?: AnthropicConnectionOptions } {
  if (o === undefined) return {};
  const vault = o.vault === undefined ? {} : { vault: { weakPolicy: "refuse" as const, rollbackTimeoutMs: o.vault.rollbackTimeoutMs } };
  return { anthropic: { connectionId: o.connectionId, backend: o.backend, ...(o.pricing === undefined ? {} : { pricing: o.pricing }), ...vault } };
}

/**
 * The parts of `text`'s base64 and base64url that do not depend on where its bytes fall in a longer encoded run (review
 * c7-f4 r1 SF): for text starting 0, 1 or 2 bytes into a 3-byte group, the whole groups after the first partial one,
 * without the last partial group (which bytes after it change). Each is at least 8 characters for text of at least 8
 * bytes. `holdsKey` takes them for every form of the key.
 */
export function base64Middles(text: string): string[] {
  const bytes = Buffer.from(text, "utf8");
  const out: string[] = [];
  for (const offset of [0, 1, 2]) {
    const start = (3 - offset) % 3;
    const whole = Math.floor((bytes.length - start) / 3) * 3;
    if (whole <= 0) continue;
    const mid = bytes.subarray(start, start + whole);
    out.push(mid.toString("base64"), mid.toString("base64url"));
  }
  return out.filter((m) => m.length >= 8);
}

/** Shortest alphabet-neutral piece searched for directly; a needle with only shorter pieces is matched on a normalised copy. */
export const MIN_ANCHOR = 4;
const STD_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const toStandard = (c: number): number => (c === 0x2d ? 0x2b : c === 0x5f ? 0x2f : c);

/**
 * True when `text` holds the standard-alphabet base64 `needle` written with either alphabet at each position (`-` for `+`,
 * `_` for `/`, mixed freely), as Node's base64 decoding (the redactor's) accepts it (review c7-f4 follow-up r1). The
 * needle's longest piece without `+` or `/` reads the same in both alphabets: each place it occurs is compared in place.
 * With no piece of `MIN_ANCHOR` characters the needle is searched in `normalised()`, the text with both alphabets mapped
 * to the standard one (built at most once per `holdsKey` call).
 */
function holdsEitherAlphabet(text: string, needle: string, normalised: () => string): boolean {
  let anchor = "";
  let at = 0;
  let from = 0;
  for (const piece of needle.split(/[+/]/)) {
    if (piece.length > anchor.length) [anchor, at] = [piece, from];
    from += piece.length + 1;
  }
  if (anchor.length < MIN_ANCHOR) return normalised().includes(needle);
  for (let i = text.indexOf(anchor); i !== -1; i = text.indexOf(anchor, i + 1)) {
    const start = i - at;
    if (start < 0 || start + needle.length > text.length) continue;
    let j = 0;
    while (j < needle.length && toStandard(text.charCodeAt(start + j)) === needle.charCodeAt(j)) j++;
    if (j === needle.length) return true;
  }
  return false;
}

/**
 * True when `text` holds `key` as the host redactor would find it: any registered form (`secretForms`), or base64 /
 * base64url of any registered form at any byte offset (`base64Middles` of each form; the redactor decodes a base64 run
 * once and matches every form in it, so base64 of the key, of its hex and of its base64 are all found), in either base64
 * alphabet or both mixed in one run. Each plain needle also as it appears inside a JSON string (a request body is JSON).
 * Substring tests: one key, no redactor windows, cheap enough for every request. Not found, as by the redactor: base64
 * nested two levels over a form (the redactor decodes once), a key split across two strings or across wrapped base64
 * lines, base64 then percent-encoded, `/` written as `\/`, hex in mixed case or colon-separated, `\u00XX` or full percent
 * escapes, base64 of the key in another text encoding (UTF-16).
 */
export function holdsKey(text: string, key: string): boolean {
  const forms = secretForms(key);
  const needles = new Set([...forms, ...forms.flatMap(base64Middles)]);
  for (const needle of needles) {
    if (text.includes(needle) || text.includes(JSON.stringify(needle).slice(1, -1))) return true;
  }
  let normal: string | undefined;
  const normalised = (): string => (normal ??= text.replaceAll("-", "+").replaceAll("_", "/"));
  for (const needle of needles) {
    if (STD_BASE64.test(needle) && /[+/]/.test(needle) && holdsEitherAlphabet(text, needle, normalised)) return true;
  }
  return false;
}

export function createProvidersBinding(deps: ProvidersBindingDeps): ProvidersBinding {
  const conn = deps.anthropic;
  if (conn === undefined) return { providers: [], cachedModels: () => undefined, credential: async () => undefined, validateStored: async () => ({ listed: false, validated: 0, failed: 0 }) };
  const connectionId = conn.connectionId;
  const outcomes: string[] = [];
  const vault: ConnectionVault = createVault({
    backend: conn.backend,
    ...(conn.vault === undefined ? { weakPolicy: "consent" } : { weakPolicy: "refuse", rollbackTimeoutMs: conn.vault.rollbackTimeoutMs }),
    ...(deps.observeVault === undefined ? {} : { onChange: (e: { readonly outcome: string }) => void outcomes.push(e.outcome) }),
  });
  deps.observeVault?.({ store: (id, secret) => vault.store(id, secret), outcomes });
  /**
   * The startup reveal while it runs, raced against ONE deadline STARTUP_WAIT_MS from its start (review n0c1-b nit): a provider
   * request waits for whichever comes first, so no request waits longer than the reveal's own bound, however late it arrives.
   */
  let startup: Promise<unknown> | undefined;
  const afterStartup = async (): Promise<void> => {
    if (startup !== undefined) await startup;
  };

  const audited = (purpose: KeyPurpose, outcome: string, id: string = connectionId): void => {
    deps.audit.append({ actor: "daemon", action: "provider.credential", target: `connection:${id}`, outcome: outcome === "ok" ? "success" : "failure", payload: { purpose, outcome } });
  };

  /** One key read for one request (or the startup validation of `id`). Throws a fixed error (the adapter makes it `no_credential`); never keeps the key. */
  const apiKey = async (purpose: KeyPurpose, id: string = connectionId): Promise<string> => {
    if (purpose === "provider_request") await afterStartup();
    let key: string;
    try {
      key = await vault.reveal(id, purpose);
    } catch (e) {
      try {
        audited(purpose, e instanceof VaultError ? e.code : "backend_failed", id);
      } catch {
        // The read failed anyway; the request is refused below.
      }
      throw new Error("credential unavailable");
    }
    // Registered before the adapter sees it, so an echo anywhere the host writes is redacted; a key the redactor
    // refuses (too short) is not used. The audit row comes before any use: a read that cannot be recorded is refused.
    try {
      // Only a key of the vault's own shape is registered: the windowed outgoing scan holds a whole form of such a key and
      // no longer one (`MAX_KEY_FORM_CHARS`, review c7 N1); any other key is unusable, never registered or sent.
      if (!KEY_RULE.test(key)) throw new Error("key shape");
      deps.redactor.registerSecret(key);
    } catch {
      // Every read is audited (DMN-5), this one too; the key is not used.
      audited(purpose, "unusable", id);
      throw new Error("credential unusable");
    }
    audited(purpose, "ok", id);
    return key;
  };

  const adapter = createAnthropicAdapter({
    connectionId,
    apiKey,
    // C7-F4: the key just read is never sent inside its own request. The guard's scan ran before the adapter read the key, so
    // a key new to this process (first read since start, or rotated in the keyring) was unknown to it.
    holdsKey,
    // The one place shipped code may use the global `fetch` (the module scanner's egress rule): handed to the adapter, which
    // keeps it to the fixed origin with redirects refused. `conn.fetch` is the binding tests' seam (never set in production).
    fetch: conn.fetch ?? ((url, init) => fetch(url, init) as unknown as ReturnType<FetchLike>),
    ...(conn.pricing === undefined ? {} : { pricing: conn.pricing }),
    ...(conn.limits === undefined ? {} : { limits: conn.limits }),
  });
  let models: readonly ModelInfo[] | undefined;
  // Every key the vault handed out is registered with the host redactor before use, in each form it knows (review c6 N2).
  const leaks = (text: string): boolean => holdsRegisteredSecret(deps.redactor, text);
  const guarded = guardProvider(adapter, { redactor: providerRedactor(deps.redactor), ...(conn.guardLimits === undefined ? {} : { limits: conn.guardLimits }) });
  const provider = pinned(guarded, leaks, (m) => (models = m));

  const describe = async (): Promise<ProviderCredential> => {
    try {
      const stored = await vault.info(connectionId);
      if (stored !== undefined) {
        return { state: "stored", backend: stored.backend, protection: stored.protection, weakConsent: stored.weakConsent, backendChanged: stored.backendChanged };
      }
      const b = await vault.backend();
      return { state: "missing", backend: b.id, protection: b.protection, policy: b.policy };
    } catch {
      return { state: "unavailable" };
    }
  };
  let lookup: Promise<ProviderCredential> | undefined;

  return {
    providers: [provider],
    cachedModels: (id) => (id === connectionId ? models : undefined),
    async credential(id, signal) {
      if (id !== connectionId) return undefined;
      // One look-up at a time (review c6 N7): a hung keyring holds one pending call, however often the list is asked.
      lookup ??= describe().finally(() => (lookup = undefined));
      const shared = lookup;
      return new Promise<ProviderCredential>((resolve) => {
        const stop = (): void => resolve({ state: "unavailable" });
        if (signal.aborted) return stop();
        signal.addEventListener("abort", stop, { once: true });
        void shared.then((c) => (signal.removeEventListener("abort", stop), resolve(c)));
      });
    },
    validateStored(signal?: AbortSignal) {
      const run = validateAll(signal);
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<void>((r) => {
        timer = setTimeout(r, STARTUP_WAIT_MS) as unknown as NodeJS.Timeout; // opaque handle under Code OSS's typings (ADR 0005)
        (timer as { unref?: () => void }).unref?.(); // never keeps the daemon alive on its own
      });
      const gate = Promise.race([run.catch(() => undefined), deadline]);
      startup = gate;
      void run
        .catch(() => undefined)
        .then(() => {
          clearTimeout(timer);
          if (startup === gate) startup = undefined;
        });
      return run;
    },
  };

  /** The startup reveal; `signal` (shutdown) stops it before the next entry. */
  async function validateAll(signal: AbortSignal | undefined): Promise<{ listed: boolean; validated: number; failed: number }> {
    let ids: string[];
    try {
      ids = (await vault.list()).map((c) => c.connectionId).filter((id) => !id.startsWith("integration:"));
    } catch {
      return { listed: false, validated: 0, failed: 0 };
    }
    let validated = 0;
    for (const id of ids) {
      if (signal?.aborted === true) break; // shutdown: no read may start once the audit writers are about to be sealed
      try {
        await apiKey("validate_connection", id); // audited and registered; the key itself is dropped here
        validated += 1;
      } catch {
        // audited by apiKey; that connection stays unvalidated, nothing is retried
      }
    }
    return { listed: true, validated, failed: ids.length - validated };
  }
}
