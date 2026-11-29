# Main's secret store in the own shell (ticket PV-N0c-2, own-shell OS-3.3)

- **Status:** proposed (docs only), revision 4 (reviews 1 to 3 folded), adding residual RR-107 (§2.1) to the register. The
  contract the PV-N0c-2 adapter and its flip are built and reviewed against.
- **Builder:** OS-3.3 (OS-3's builder), after OS-3.2; contract: this note. The flip (§6) is PV-N0c-2's last pull request.
- **Decides** two things: the provider connection id (§6.1) and that main's cipher calls use `safeStorage`'s asynchronous API
  (§2.1). Everything else restates `secret-broker.md` (§3, §5, §6.1) and its §3.4 handoff list as testable requirements for
  main, and places them in the own shell (ADR 0011).
- **Related:**
  - `docs/design/secret-broker.md` (the broker design, gate lines 1 to 8 in §5, the nine guarantees of §3.4 and the "What
    PV-N0c-2 must still prove" list of §6.1; all on main with PV-N0c-1 slice (b), and restated below so this note stands alone);
  - `docs/design/own-shell-main-seam.md` (the OS-3 split; this is the secret half of slice 3.3);
  - `docs/design/own-shell-plan.md` (OS-3.3, OS-27 the development and CI keyring rig);
  - `packages/daemon-host/src/main/secret-store.ts` and `secret-files.ts` (PV-N0a: the store and the record folder, built);
  - `packages/daemon-host/testing/secrets-main.ts` (`FakeSecretsMain`: the model the daemon side is tested against).

## 1. What exists and what is left

| Part | Where | State |
|---|---|---|
| Record format, frame, name binding, weak refusal, `v11` check on Linux, per-name serialization, budgets and limits, closed errors and events | `daemon-host/src/main/secret-store.ts` | Built and tested with a fake synchronous cipher (PV-N0a). **Changes** for the asynchronous cipher (§2.1) |
| The record folder on the real file system: folder checks, no-follow reads, atomic durable writes, temporary-file cleanup | `daemon-host/src/main/secret-files.ts` | Built and tested on a real temporary directory (PV-N0a) |
| The daemon's backend, its reconciliation, the startup reveal and the shutdown stop, behind a composition option that is off | `daemon-host/src/secrets-backend.ts`, `compose-secrets.ts`, `compose.ts` | Built and merged (PV-N0c-1) |
| **The cipher adapter:** `safeStorage`'s asynchronous API as the store's `SecretCipher` | `apps/desktop/main/` | **PV-N0c-2** |
| **The wiring:** one store per app, started once after ready and before the fork, answering `secrets.*` on the daemon's control channel | `apps/desktop/main/seam.ts`, `startMainSeam`: the `DaemonSupervisor`'s `onRequest` is the branch point | **PV-N0c-2** |
| **The conformance run** of §4 against the real store, and the fake brought into line with it | `apps/desktop/test/`, `daemon-host/testing/` | **PV-N0c-2** |
| **The flip** (§6) | `packages/daemon-host/src/entry.ts` | **PV-N0c-2, last** |

## 2. What main implements

### 2.1 The cipher: asynchronous calls only [D]

**Decision:** main's secret store calls only `isAsyncEncryptionAvailable`, `encryptStringAsync` and `decryptStringAsync` (and
the synchronous `getSelectedStorageBackend`, which reads a setting and touches no keyring). It never calls `isEncryptionAvailable`,
`encryptString`, `decryptString` or `setUsePlainTextEncryption`. **Why:** the synchronous calls block main's thread while the
keyring answers or prompts (the Electron 45 documentation says so, and the synchronous availability check reports
"unavailable" on Linux even with a working keyring, the bug the anchor cipher is being fixed for separately). A blocked main
thread runs no budget timer, answers no `info`, serves no other name and no window: review 1 measured a 90 ms synchronous
`encrypt` under a 30 ms budget answering `ok` at 92.6 ms. A timer around a synchronous call cannot fix that; only a call that
returns while the keyring works can.

- **The `SecretCipher` port becomes asynchronous:** `status(): Promise<{ available, backend }>` (`backend` any string; the
  store maps it onto the closed list), `encrypt(plain): Promise<Uint8Array>` and `decrypt(data): Promise<{ plain, reencrypt? }>`.
  Protection is not the port's: the store's readiness derives it from the probe below (`secret-readiness.ts`). The store, its
  fake cipher and its tests change first, in their own pull request; the `safeStorage` adapter follows in the next.
- **Readiness is one shared step whose waiters are bounded.** Electron starts ONE asynchronous encryptor, lazily, and holds every availability,
  encrypt and decrypt call until it is ready (`electron_api_safe_storage.cc`). The adapter makes that explicit: readiness is
  `isAsyncEncryptionAvailable()` followed by ONE probe, `encryptStringAsync` of a fixed non-secret string, both asked once per
  process after `ready`. Readiness gives `{ available, backend, protection }`. A request that needs the cipher (`info`, `put`,
  `get`) and finds readiness pending waits for it **outside the running slots**: at most 4 such waiters at once (more answer
  `failed` at once), and each leaves the waiting set at its own budget. `meta`, `list` and `remove` never wait for readiness, so
  they stay usable while it hangs.
- **What is bounded, and what is not.** Bounded: the waiters (at most 4, each to its budget) and the native operations main
  starts for readiness (at most one availability call and one probe in flight per process, never repeated). NOT bounded: the
  readiness step itself, which the native API cannot cancel, so ONE process-level subscription on it may stay alive until it
  settles or main restarts. That subscription holds no expired request, no secret, no answer closure and no growing list; when
  readiness settles it wakes only the waiters still in the set. Resource test: repeated batches of 4 waiters that time out,
  then readiness settles: zero request callbacks and timers retained between batches, at most one native operation and one
  subscription throughout, no expired `put` starts after settlement. A mutant that races each waiter on the native promise
  (one retained callback per caller) must fail it.
- **The probe's ciphertext is discarded** as soon as its first three bytes give the protection: it is never stored, written to
  a file, put in an answer or an event, or logged. Only the derived `{ available, backend, protection }` is kept.
- **Status never rests on availability and the backend name alone.** On Linux with a keyring daemon but no unlocked login
  keyring, `isAsyncEncryptionAvailable()` answers true and the backend reads `gnome_libsecret`, yet the encryptor uses
  Chromium's fixed key and writes `v10` (found in the anchor fix's review). So on Linux `protection` comes from the probe's prefix:
  `v11` is `os_protected`; `v10`, anything else, or a failed probe is `none`. A backend string outside the closed `CipherBackend`
  list becomes `unknown`, never a cast. On macOS and Windows the backend is `macos_keychain` or `windows_dpapi` and the prefix is
  never judged. **Fail closed:** `available: false`, `basic_text`, `unknown` or protection `none` refuse every `put` with the
  visible reason (gate 4), and nothing is written. **And every `put` still checks its own ciphertext:** a Linux result that does
  not start with `v11` is `refused` and not written, whatever readiness said. Test and mutant: async available, backend
  `gnome_libsecret`, the encryptor returning `v10`: `info` reports protection `none`, the daemon's store and a raw `put` are
  `refused`, no file exists. Each of these mutants must fail it: the probe's prefix ignored, and the per-`put` check removed (the
  latter with a fake whose probe gives `v11` and whose later `encrypt` gives `v10`).
- **No live lock detection.** Once ready, the encryptor holds its key in memory for the life of the process; asking
  `isAsyncEncryptionAvailable()` again is not a keyring health check, and a keyring locked later is not seen until main
  restarts. The note claims no detection beyond that (§5 lists what each state actually gives).
- **A cipher call after readiness is running work.** It runs inside the operation's running slot (2 at once, with the file
  calls), and its name stays held until the cipher promise settles, as for a file call. The budget timer really fires while the
  call is pending: the request answers `failed` at its budget, and the operation then starts no step it had not begun (a late
  `encrypt` writes nothing; a late `decrypt` is dropped). **A hung call is bounded:** its request is answered `failed` at its
  budget, its slot and name stay held until it settles, other names are served while a running slot is free, and `info` is
  answered from readiness, never from a slot. Two such hung calls hold both slots: the jammed broker of `secret-broker.md` §3.4
  (`secret_jammed`, once per episode), not a new state. A slot is never freed early to make a test pass. `info` has its own 5 s
  budget.
- **A readiness that never settles** makes every credential unavailable until main restarts: `info`, `put` and `get` answer
  `failed` at their budgets, while `meta`, `list` and `remove` keep working. If readiness settles late, the next requests proceed
  normally. This narrows gate 6 ("other connections usable") for a shared keyring failure: **residual RR-107** (register row
  added with this note; the id follows main's RR-101 and the open DC-4 and DC-1a notes' RR-102 to RR-106), accepted until a
  re-probe policy lands.
- **A re-probe policy is out of scope, and why.** A bounded re-probe (no sooner than N seconds after the last, at most one in
  flight, never inside a running slot) would help only if a second probe could give a different answer in the same process. In
  the pinned Electron it cannot: the process requests ONE asynchronous encryptor (`electron_api_safe_storage.cc`), so a hung
  initialisation cannot be replaced by a new one, and a settled one keeps the key provider it chose (a `v10` fallback stays
  `v10` after the user unlocks the keyring). A re-probe would repeat the same answer, cost a native call, and suggest a recovery
  the process does not have. So the visible reason for an unavailable or `none` keyring says to unlock the keyring and restart
  Axis. **The OS-27 rig checks the premise:** unlock the keyring after a hung and after a `v10` readiness, and probe again in
  the same process. If a later probe ever gives a different answer, the policy comes in, in exactly the bounded shape above, and
  RR-107 closes with it.
- **`decryptStringAsync`'s `shouldReEncrypt`** is not acted on: the record is not rewritten (a rewrite is a `put` the daemon did
  not ask for). The store reports one closed event, `secret_reencrypt_advised`, with no name.
- **The ciphertext prefix rule is re-proved for the asynchronous encryptor.** The store requires `v11` at the start of every
  Linux write and reports `v10` as `none` on read (`secret-store.ts`). That the asynchronous encryptor writes `v11` under a real
  keyring and `v10` under `basic_text` is evidence for the flip (§5, OS-27's rig), not an assumption; if it writes something else,
  the store refuses the write (fail closed) and the rule is revised before the flip.
- **Byte handling** stays as in `safe-storage.ts`: `Buffer.from` on the way in, a fresh `Uint8Array` on the way out, methods
  called on the `safeStorage` object. The adapter is structural over a `SafeStorageLike` holding only the calls above, so the
  tests run it without Electron; a source pin proves no synchronous call is named. A native exception's text never reaches an
  answer, an event or a log.
- **No authentication claim.** `safeStorage` is unauthenticated AES-CBC on macOS and Linux (RR-88): a changed ciphertext can
  decrypt to an acceptable frame. The frame and name binding catch moves and garbage, not a forger with the key.

### 2.2 The store, the routing and the answers

- **The store**: `createSecretStore({ cipher, files: createSecretFiles(secretsDirPath(config.dataDir)), platform, timers,
  onEvent })`, ONE per app. `secretsDirPath` takes the daemon's data folder (`secret-files.ts`), so with `config.dataDir` =
  `<base>/daemon` the records live in `<base>/secrets`, outside every daemon file. The adapter tests pin that derivation for two
  configured data roots, and that the folder is never under `config.dataDir`. `main/index.ts` gains the exports of the store and
  the files module.
- **Ordering.** `startMainSeam` already runs after `app.whenReady()` (`main/main.ts`) and awaits its preparation before
  `supervisor.start()`. `store.start()` is awaited in that same chain, before the fork; it checks the folder and removes leftover
  temporary files, and asks the cipher nothing. Its resolving proves neither a secure backend nor a clean folder (start reports
  failures as closed events): the first `info` and the first file operation decide.
  **The start is bounded** by `SECRET_START_BOUND_MS`, 120 s, the anchor's first-operation bound (`secret-answers.ts`): a
  hung folder holds the fork at most that long; past it the fork goes ahead, `secret_start_timeout` is reported once, and the
  start keeps running (a `put` racing a cleanup still running fails as `failed`, never lands a partial record).
- **The routing.** Every daemon-to-main request goes `DaemonSupervisor.onRequest` to `createMainAnswers`
  (`daemon-host/src/main/answers.ts`), wired in `startMainSeam`; nothing answers `secrets.*` today. N0c-2 branches in `onRequest`:
  `secrets.*` to the store, everything else to `createMainAnswers` as now, so the answers module stays window and anchor only.
  Main answering `secrets.*` turns nothing on in the daemon: with the option absent the daemon sends none, and an unsolicited
  `secrets.result` matches no pending request.
- **The answers** (`daemon-host/src/main/secret-answers.ts`). A `secrets.*` message is parsed with `daemon-host/src/control/secrets-messages.ts` (already in `main.cjs`'s
  graph), handed to `store.handle`, and answered with one `secrets.result` carrying the same `requestId`. The answer object is
  built fresh for each message (guarantee 7). A message that fails the schema gets no answer; the daemon times out
  (`backend_failed`). Main logs closed event names only: never a name, a secret, a path or an exception text.
- **Nothing else crosses.** No renderer path, preload function or IPC channel reaches the store or `safeStorage`, and no fault
  injection is added to one; a source pin in the OS-3.3 tests proves it.

### 2.3 The file-system boundary, as built

- The folder is checked (real directory, the user's, `0700`, no symlink) and each entry is opened `O_NOFOLLOW | O_NONBLOCK` and
  re-checked on the handle (regular file, `0600`, at most 16 KiB). These are **checked paths, not a pinned directory**: the check,
  the open, the rename and the folder sync each resolve the path again, so a process of the same user can swap `<base>/secrets`
  between them, or hard-link a record. That is inside RR-88's same-user scope, not a new control.
- 256 is a bound on canonical entries, not on the folder: `list` and cleanup read the whole directory, and ignored files or
  leftover ciphertext temporaries may sit there. Bounded logical storage, in a folder only the same user can fill.
- Names are never raw path components: the record name is the lower-case hex of the canonical name, so dots, case and Windows
  device names (`con`, `nul`) do not reach the file system as such.

## 3. The messages

The six requests and their answers are `secret-broker.md` §3.4's table; the schemas are `secrets-messages.ts`. Every answer is a
value of the request's own kind, or one closed error:

| Error | Means | For a `put` |
|---|---|---|
| `not_found` | no record of that name | nothing was written |
| `refused` | weak or unavailable backend, a write that would land elsewhere, a `v10` ciphertext on Linux, or the 256-entry cap | nothing was written |
| `corrupt` | a record that is not this name's exact frame, an unknown prefix, bad JSON or metadata | nothing was written |
| `failed` | a file-system or cipher failure, a full queue, or the budget ran out | **unknown**: a late write may still land (the daemon reconciles) |

**Two admission layers, two numbers.** The daemon's control client admits at most 8 outstanding `secrets.*` requests in all
(`client.ts`; the 8-limit residual of `secret-broker.md` §6 gate 6) and orders them per name. Main's store admits, for the five
file operations, 2 running, 4 waiting and 6 outstanding (an overdue operation that has not settled still counts); `info` is
outside those counts. Requests waiting for the cipher's readiness (§2.1) are a third, separate set of at most 4, outside
the running slots. Neither existing number is changed by this note.

## 4. The nine guarantees, as requirements with tests

Two harnesses, both in `packages/daemon-host/testing/secrets-conformance.ts`, each run against a "main" the caller supplies:

- **End to end:** each scenario goes through the daemon's REAL backend (and, for guarantee 8, the real composition). This shows
  the daemon and main agree, but the daemon's own per-name ordering can hide a main that orders nothing.
- **Raw main:** requests sent straight to main's `handle`, without the daemon's ordering, with the starts, settlements and
  answers of each operation observed. Every raw answer goes through the real control boundary (`@axis/protocol`'s
  `inspectMessage` and the mux's validation), not only a structured-clone round trip, which keeps aliases and cycles.

`daemon-host` runs both against `FakeSecretsMain`; `apps/desktop` runs both against the real store, real files and a fake
asynchronous `safeStorage`. **The fake is brought into line first:** it allowed 8 outstanding, had no two-running bound, and
refused `info` at saturation; it now has main's 2, 4 and 6, the `info` bypass and the 4 readiness waiters, or a scenario is marked
"real store only" in the list with its reason. No number changes silently. As built (N3): rows 1a to 7 raw, a hung readiness
(`5r`: at most 4 waiters, a later request for a waiting name kept behind it) and a woken waiter keeping its budget from accept
(`5a`), and rows 1a, 1b, 3, 4, 5 and 6 end to end; 1b is real store only (the model has one work step, no cipher step before the
write). Row 3 runs the metadata-mismatch refusal, the one that comes before any cipher or file work (`corrupt` and
`not_found` are never a `put`'s answer); the later refusals (a `v10` ciphertext, the entry cap) have their own store tests. Row 7's raw check is the
control boundary on every answer; main's answers re-parse each value (`secret-answers.ts`), so a store that shared one object
would still answer a fresh one, and the mutant of that re-parse is in `scripts/mutation/secret-main-wiring.mjs`. The raw
scenarios wait on a barrier (no file or cipher call in flight but the held ones), not on a delay. Rows 8 and 9 are the
composition's: PV-N0c-1's composition tests run them against the fake, and against the real main they come with the flip's gate
7 (§5).

| # | Requirement (main) | Raw-main scenario | End-to-end scenario |
|---|---|---|---|
| 1a | One operation per name; a running one keeps its name until its work settles, even after it answered `failed` | A `put` whose file write had started is held past its budget (answered `failed`), then a `get` for the name arrives: the `get` waits, starts its record work only after the write settled, and sees the landed record | A timed-out `put` and the daemon's reconciling `get`, which may ARRIVE before the write settles; it is EXECUTED after, and sees the landed record |
| 1b | A timed-out cipher step starts no write | A `put` whose `encrypt` is held past its budget, then settles, with no prior record: nothing is written; a `get` arriving meanwhile starts after the `encrypt` settled and answers `not_found` | The reconciling `get` answers `not_found`; the daemon reports the put as not stored |
| 2 | A request answered `failed` while waiting never runs | A second `put` sent to main behind a held one, its budget passed (answered `failed`); the first is then released: the second never starts, no record of its value | (masked by the daemon's ordering; raw only) |
| 3 | Only `failed` may mean "maybe written" | `refused`, `corrupt`, `not_found` to a `put`: record bytes and metadata unchanged | A write that lands, then a folder-sync failure: `failed`, the backend's `get` reads the landed record |
| 4 | A `put` whose `meta.backend` or `meta.protection` is not where main would write is refused, never written | Each field mismatched on its own: `refused`, zero writes | Through the backend: `refused`, no file |
| 5 | Budgets from accept (60 s for `get` and `put` on macOS and Linux, 5 s otherwise); 2 running, 4 waiting, 6 outstanding; `info` never queues | Hung operations on distinct names: exactly 2 start, 4 wait, the 7th answers `failed` at once; an overdue running one keeps its slot until it settles; `info` answered while all are held; each budget counted from its own accept | A hung `get` fails within its budget; another name stays usable |
| 6 | `get`, `meta` and `list` report protection from the ciphertext's first three bytes (Linux) | A hand-placed `v10` record reads `none` on all three; a record whose stored metadata says `os_protected` over a `v10` ciphertext reads `none` | The vault refuses its reveal |
| 7 | No shared reference inside an answer | A `list` whose entries could share one metadata object: the answer passes `inspectMessage` (an aliasing mutant is refused as `shared-reference`) | Every answer accepted by the daemon's mux |
| 8 | Each start: a `list`, then an `info` and a `get` per provider entry; the `list` includes integration entries | (not a main property) | The real composition's startup reveal against a store holding both kinds: integration entries listed, never read |
| 9 | A weak record's plaintext reaches the daemon on every start | (as 8) | Gate 7 (§5): the canary run includes a weak provider record, and the weak-entry refusal mutant fails it |

- **The desktop app consumes the list** through a test-only export of `@axis/daemon-host`:
  `"./testing/secrets-conformance": { "test": { "types": …, "default": "./dist/testing/secrets-conformance.js" } }`, with no
  unconditional fallback, so without the `test` condition the subpath does not resolve. The app's tests run under
  `node --conditions=test`; esbuild picks its own conditions, and `apps/desktop/scripts/bundle.mjs` never names `test`.
- **OS-3.3 test requirement:** `apps/desktop/test/bundle.test.mjs`, which pins `main.cjs`'s `daemon-host` inputs to an exact list,
  its byte budget and the exports map, also asserts for **every** production bundle: a non-empty input graph; after separator
  normalisation, no input path with a `/testing/` segment and none whose base name is a conformance file. Two in-memory esbuild
  mutants must fail it: the package subpath with the `test` condition turned on, and a relative import that bypasses the exports
  map. A runtime load esbuild never resolved is outside this check; the source pin of §2.2 covers main's files.
- **Pairs of tests and mutants**, each required to fail its test: the adapter leaking the canary (startup weak read included), a
  `v10` write accepted, a metadata mismatch accepted, an overdue slot or name released early, an expired waiting `put` executed,
  a synchronous `safeStorage` call, readiness run inside a running slot, the probe's `v10` prefix ignored, the per-`put` prefix
check removed, a leaked testing import, and the platform guard bypassed.

## 5. Before the flip: what N0c-2 proves

From the N0c-1 slice reviews and review 1 of this note (`secret-broker.md` §6.1 holds the first list):

- **Gates 1 to 5 in a built app** (Linux first, §6.2): a key stored through the broker is read back by the providers binding,
  and no file under `<base>/daemon`, the journal or renderer state holds it; `0600` records in a `0700` folder; a moved record or
  a changed frame reads `corrupt` with the real cipher; Linux `basic_text` refuses every store with the visible reason; a
  hand-placed `v10` record reads `none` and is refused by the vault; the asynchronous encryptor's prefixes as §2.1 states. These
  need a real keyring: **OS-27's rig is a hard dependency of the flip, not of the adapter.**
- **Main's share of gate 7**: a canary through the real main-to-daemon path, capturing main's diagnostics and errors as well as
  the daemon's logs, covering a cipher failure, late and failing answers and the startup reveal's read of a weak record (§4 row
  9), and the startup reveal's order against a store holding provider and integration entries (§4 row 8). The
  authorised `get` answer carries the secret by design; the scan covers logs, errors, events and every other output. A mutant
  that leaks the canary at the adapter's boundary (an answer to another request, an event, a log line) must fail it.
- **Gate 8 at the adapter's boundary**: with the adapter's own chosen path, a folder with another mode or owner, or a symlinked
  folder, makes every file request `failed` (`info` checks no folder, by design). A symlinked entry is per entry: a read or write
  of that name is refused, `list` leaves it out, `remove` unlinks the link without following it, and healthy names stay usable.
  A non-canonical file name is ignored by `list`; a malformed, oversized or aliased answer is a `backend_failed` at the daemon through the real control
  boundary, never a partial value; a bad name in the startup list is skipped and reported. The tests name which of them reuse
  N0a's and N0c-1's evidence and which exercise the new path selection, routing and answer construction.
- **Gate 6 for a stalled keyring**, two cases under OS-27's rig, each with main's heartbeat timer keeping time:
  - **Readiness hung** (the first use waits on a locked keyring that prompts): two `put`s for two names and repeated `info`
    answer `failed` at their budgets; a third, file-only request (`list`, `meta`) completes; no running slot is taken; once the
    prompt is answered, the next requests succeed. A mutant that runs readiness inside a running slot must fail it.
  - **A warmed encryptor's call hung** (if the rig can stall one after readiness): that request answers `failed` at its budget,
    `info` is answered and another name completes while a slot is free.
  If the asynchronous path still blocks main's thread, the flip does not happen.
- **Gate 6 for stalled file work**: genuinely pending file system calls (OS-27's rig: a mount that stalls on open), not a FIFO,
  which `O_NONBLOCK` refuses at once. The request fails within its budget, other names stay usable until the running slots are
  held, and the jammed event is reported once.
- **What each keyring state actually gives** (traced through `vault.ts` and the bindings; every case closed, the record kept,
  no fallback key, no silent delete):

  | State | Main answers | Vault reveal | Integrations | Providers |
  |---|---|---|---|---|
  | Readiness pending past the budget | `info`, `get` `failed` | `backend_failed` | `internal` | read fails |
  | Unavailable at readiness, same backend id | `info` `available: false`; `get` `failed` | `backend_failed` (the failed `get` is caught first) | `internal` | read fails |
  | Another backend selected, `get` fails | `get` `failed` | `backend_failed` | `internal` | read fails |
  | Another backend or protection, `get` succeeds | the value, with the record's meta | `weak_entry` (the comparison after the read) | `needs_reconnect` | read refused |
  | The key replaced under the same backend id | `get` `failed` (decrypt rejects) or `corrupt` (wrong frame) | `backend_failed` | `internal` | read fails |
  | Metadata status (`vault.info`, no decrypt), current `info` fails (readiness pending past its budget, or any main failure) | `info` `failed` | `vault.info` throws `backend_failed` | status `internal`, no connection state | n/a |
  | Metadata status, current `info` succeeds and its protection is `none`, or its backend id OR its protection differs from the record's (`backendChanged: true`; e.g. a record of `gnome_libsecret`/`os_protected` with the current `kwallet`/`os_protected`) | `info` and `meta` answered | `vault.info` reports it | status `needs_reconnect` | n/a |
  | Metadata status, current `info` succeeds and matches the protected record on BOTH backend id and protection (including a key replaced under the same id, and a cached key whose keyring was locked later) | `info` and `meta` answered | `backendChanged: false` | status `connected` (a later reveal may still fail `internal`, rows above) | n/a |
  | Keyring locked after readiness | not seen (the key is in memory) | reads keep working until restart | `connected` | reads work |

  So "needs reconnect" comes only from the weak-entry reveal and from a metadata status whose current `info` succeeded and
  shows a changed backend id or weak or changed protection, never from a failed read or a failed `info`. Metadata alone cannot
  diagnose a key replaced under the same id or a later lock. Gate 6's locked-keyring clause therefore holds only in those two conditions; a closed
  "stored but unreadable" state for a failed read needs a read and a new mapping, and stays open (§7). **Tests:** each row is
  asserted through both binding paths, the reveal (integrations and providers) and the metadata status, beside each other,
  including a fixture whose backend id alone changed (`gnome_libsecret` to `kwallet`, both `os_protected`).
- **Crash injection at each write step**, on the real file system (owned by the OS-3.3 builder): the writer is killed at
  observed points, not after a guessed delay: after the temporary file is created, after its `fsync`, after the `rename` and
  before the folder `fsync`, and during a `remove`. After a restart: the old record or the new one, never a mix (after a
  `remove`, the whole old record or none); no temporary file once `start()` ran; a temporary file is never read as a record.
- **The N0c-1 slice (b) re-check nits**, fixed in the daemon before the flip: one startup-wait deadline counted from ready (not
  10 s per request); a behavioural test that the read in flight at shutdown gets its 1 s before the seal; the wait timer
  unref'd.

## 6. The flip

### 6.1 The provider connection id [D]

The entry passes `secretBroker: { connectionId: "anthropic" }`: a fixed id under the vault's name rule, set in the entry only,
never from settings, the environment or the renderer. **Why:** the daemon serves one provider connection today, and a
configurable id would be an input that chooses which stored secret the composer reveals. A second provider connection means a
second id in the entry (an entry-side map) or a second backend instance; it is not made configurable now. Decided by the project
lead on 2026-11-28 under the owner's delegation; the owner is told that the first provider connection is fixed.

### 6.2 Per platform

The flip is per platform: the entry turns the broker on only on a platform whose adapter evidence (§5) exists. The platform is
the daemon process's own (`deps.platform`, which `daemon-entry.ts` takes from `process.platform` and which the entry already
requires to equal the init config's); no setting, environment variable or bit from main enables it.

| Platform | Evidence | Broker on at the flip |
|---|---|---|
| Linux | §5 in a built app with OS-27's rig (libsecret, and `basic_text` for the refusal) | Only when that evidence passed |
| macOS | Keychain prompts and the sheet behaviour are not exercised by any test here | No, until its own evidence |
| Windows | **Not verified:** DPAPI through `safeStorage`, and the claim that the record files inherit the profile folder's ACL (`secret-broker.md` §3.1), are not tested anywhere; POSIX mode tests earn nothing here | No, until its own evidence |

Where it is off, the daemon behaves as today: the composer serves the mock only and the integrations show `available`.

### 6.3 The change and the pins it inverts

- **In `packages/daemon-host/src/entry.ts`:** a module-private predicate `brokerOn(platform)`, true for `"linux"` only (not an
  exported or mutable set), and the composition call gains
  `...(brokerOn(deps.platform) ? { secretBroker: { connectionId: "anthropic" } } : {})`. Main's side (store, files, adapter,
  routing and the `main/index.ts` exports) lands before, in the adapter pull requests.
- **Inverted on purpose, in the same pull request:**
  - `test/integrations/handlers.test.ts` "the daemon entry never turns the secret broker wiring on" becomes "the entry turns it
    on with exactly this field and id, only where `brokerOn` holds";
  - its "no integrations option" pin stays as it is: the entry still passes no `integrations` option (the broker backend reaches
    the integrations binding through the composition, not the entry), and the single-backend guard stays.
- **Kept:** the composition-level tests with the option absent (`test/slice/secrets-broker.test.ts` "off") still prove zero
  sends; they now stand for the unlisted platforms.
- **New with the flip:**
  - entry runs for `linux`, `darwin` and `win32`: the option and the startup reveal present on Linux only, zero `secrets.*`
    sends elsewhere;
  - on Linux, a built-app check that the startup `list`, `info` and `get` and every later `secrets.*` request are answered once
    by main, with their own `requestId` and kind (no daemon timeout in a normal start);
  - the reviewer checks the diff against this list; a source diff complements the behavioural tests and replaces none.

## 7. Open items

- If OS-3.2 splits `seam.ts` for the line limit, the branch point of §2.2 moves with `startMainSeam`; OS-3's builder names the
  file.
- A closed "stored but unreadable" state for a record whose key changed under the same backend id (§5), with its mapping to the
  integrations and providers UI: a later ticket with the reconnect UI (INT-1, PRV-1).
- Record lifetime: copying the ciphertext to another user or machine is not a supported migration (decryption needs the OS-held
  key, which a keyring backup may or may not carry; the `v11` prefix promises no machine binding). Uninstalling leaves
  `<base>/secrets` in place; no secret clean-up on uninstall is designed here.
- macOS and Windows evidence: separate tickets after the Linux flip.
