# Main's secret store in the own shell (ticket PV-N0c-2, own-shell OS-3.3)

- **Status:** proposed (docs only), revision 2 (review 1 folded). The contract the PV-N0c-2 adapter and its flip are built and
  reviewed against.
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

- **The `SecretCipher` port becomes asynchronous:** `status(): Promise<{ available, backend }>`, `encrypt(plain):
  Promise<Uint8Array>`, `decrypt(data): Promise<string>`. The store, its fake cipher and its tests change with it, in the same
  pull request as the adapter.
- **`status()`** resolves `available` from `isAsyncEncryptionAvailable()` and, on Linux, `backend` from
  `getSelectedStorageBackend()`; on macOS `macos_keychain`, on Windows `windows_dpapi`. A backend string outside the closed
  `CipherBackend` list becomes `unknown`, never a cast. **Fail closed:** `basic_text`, `unknown` or `available: false` refuse
  every `put` with the visible reason (gate 4); nothing is written. Status is asked on every `info` and every `put`, never cached
  from startup, so a keyring that becomes unavailable later refuses the next `put` and fails a decrypt closed. Concurrent asks
  share one pending call, so a hung initialisation does not pile up calls.
- **The cipher call is running work.** It runs inside the operation's running slot (2 at once, with the file calls) and its
  name stays held until the cipher promise settles, as for a file call. The budget timer now really fires while a cipher call is
  pending: the request answers `failed` at its budget, and the operation then does no step it has not begun (a late `encrypt`
  writes nothing, a late `decrypt` is dropped). `info` has its own 5 s budget and never queues behind file work.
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
- **The routing.** Every daemon-to-main request goes `DaemonSupervisor.onRequest` to `createMainAnswers`
  (`daemon-host/src/main/answers.ts`), wired in `startMainSeam`; nothing answers `secrets.*` today. N0c-2 branches in `onRequest`:
  `secrets.*` to the store, everything else to `createMainAnswers` as now, so the answers module stays window and anchor only.
  Main answering `secrets.*` turns nothing on in the daemon: with the option absent the daemon sends none, and an unsolicited
  `secrets.result` matches no pending request.
- **The answers.** A `secrets.*` message is parsed with `daemon-host/src/control/secrets-messages.ts` (already in `main.cjs`'s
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
outside those counts. Neither number is changed by this note.

## 4. The nine guarantees, as requirements with tests

Two harnesses, both in `packages/daemon-host/testing/secrets-conformance.ts`, each run against a "main" the caller supplies:

- **End to end:** each scenario goes through the daemon's REAL backend (and, for guarantee 8, the real composition). This shows
  the daemon and main agree, but the daemon's own per-name ordering can hide a main that orders nothing.
- **Raw main:** requests sent straight to main's `handle`, without the daemon's ordering, with the starts, settlements and
  answers of each operation observed. Every raw answer goes through the real control boundary (`@axis/protocol`'s
  `inspectMessage` and the mux's validation), not only a structured-clone round trip, which keeps aliases and cycles.

`daemon-host` runs both against `FakeSecretsMain`; `apps/desktop` runs both against the real store, real files and a fake
asynchronous `safeStorage`. **The fake is brought into line first:** today it allows 8 outstanding, has no two-running bound, and
refuses `info` at saturation; it gains main's 2, 4 and 6 and the `info` bypass, or a scenario is marked "real store only" in the
list with its reason. No number changes silently.

| # | Requirement (main) | Raw-main scenario | End-to-end scenario |
|---|---|---|---|
| 1 | One operation per name; a running one keeps its name until its work settles, even after it answered `failed` | A `put` whose cipher or write is held past its budget, then a `get` for the name: the `get` starts only after the `put` settled and sees its write | A timed-out `put` and the daemon's reconciling `get`: the `get` reaches main after the `put`'s work settled |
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
  a synchronous `safeStorage` call, a leaked testing import, and the platform guard bypassed.

## 5. Before the flip: what N0c-2 proves

From the N0c-1 slice reviews and review 1 of this note (`secret-broker.md` §6.1 holds the first list):

- **Gates 1 to 5 in a built app** (Linux first, §6.2): a key stored through the broker is read back by the providers binding,
  and no file under `<base>/daemon`, the journal or renderer state holds it; `0600` records in a `0700` folder; a moved record or
  a changed frame reads `corrupt` with the real cipher; Linux `basic_text` refuses every store with the visible reason; a
  hand-placed `v10` record reads `none` and is refused by the vault; the asynchronous encryptor's prefixes as §2.1 states. These
  need a real keyring: **OS-27's rig is a hard dependency of the flip, not of the adapter.**
- **Main's share of gate 7**: a canary through the real main-to-daemon path, capturing main's diagnostics and errors as well as
  the daemon's logs, covering a cipher failure, late and failing answers and the startup reveal's read of a weak record. The
  authorised `get` answer carries the secret by design; the scan covers logs, errors, events and every other output. A mutant
  that leaks the canary at the adapter's boundary (an answer to another request, an event, a log line) must fail it.
- **Gate 8 at the adapter's boundary**: with the adapter's own chosen path, a folder with another mode or owner, a symlinked
  folder and a symlinked entry make every file request `failed` (`info` checks no folder, by design); a non-canonical file name
  is ignored by `list`; a malformed, oversized or aliased answer is a `backend_failed` at the daemon through the real control
  boundary, never a partial value; a bad name in the startup list is skipped and reported. The tests name which of them reuse
  N0a's and N0c-1's evidence and which exercise the new path selection, routing and answer construction.
- **Gate 6 for a stalled keyring**: under OS-27's rig, a cipher call that waits (a locked keyring that prompts) while main's
  heartbeat timer keeps time, `info` is answered and a request for another name completes; the waiting request answers `failed`
  at its budget. If the asynchronous path still blocks main's thread, the flip does not happen; narrowing the guarantee would be
  a residual decision taken then, with the next free id of the register at that time.
- **Gate 6 for stalled file work**: genuinely pending file system calls (OS-27's rig: a mount that stalls on open), not a FIFO,
  which `O_NONBLOCK` refuses at once. The request fails within its budget, other names stay usable until the running slots are
  held, and the jammed event is reported once.
- **A keyring that changed between runs**, in two cases, both closed, the record kept, no fallback key, no silent delete:
  - **Locked or gone** (status reports `available: false` or another backend): the vault sees a backend other than the record's
    and answers `backend_changed`; the integrations binding shows `needs_reconnect`, as N0c-1 proved at daemon level.
  - **The key replaced under the same backend id**: `decryptStringAsync` rejects (`failed`) or returns a wrong frame (`corrupt`).
    The daemon turns both into `backend_failed`: the integrations binding answers `internal`, the providers binding fails the
    credential read. That is NOT "needs reconnect" today, and `list` and `meta` do not decrypt, so they still report the record
    `os_protected`. Telling "stored but unreadable" apart needs a read and a new closed state; that mapping and its UI are not
    PV-N0c-2's and stay open (§7). The note claims no detection it does not have.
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
