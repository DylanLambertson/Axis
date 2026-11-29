# Disconnecting an integration (ticket PV-N2-disc)

- **Status:** proposed, revision 3. The contract the `axis.integrations/1.disconnect` handler is built and reviewed against.
  This revision also changes one planned contract fact: `disconnect` requires an idempotency key (§2.1).
- **Builder:** PV-N2-disc. Slice 1 is this note and the planned-spec change; slice 2 is the handler, the moved rows and the
  tests (§9).
- **Scope:** disconnect, and the lifecycle rule that connect and refresh must follow so a disconnect stays done (§3.4). Connect,
  the device-code flow, refresh, scope recording and token revocation at the service stay PV-N2 (`product-vision-v2-tickets.md`
  §5.1).
- **Related:** `docs/design/net-read-slice.md` (the read flow, its steps and §4.1 cancel); `docs/adr/0009-integrations-and-credential-proxy.md`;
  `packages/protocol/src/integrations.ts` (the planned `disconnect` spec: `write`, tier 1, 10 s);
  `packages/daemon/src/pipeline.ts` and `execute.ts` (the idempotency store and when a key is kept); `packages/vault/src/vault.ts`
  (`remove`, serialized per name); `docs/design/secret-broker.md` (the backend under the vault in production).

## 1. What disconnect does

`axis.integrations/1.disconnect { projectId, integrationId }`, with an idempotency key in the envelope, removes the vault entry
`integration:<id>` (Space scope, one entry per integration) and answers `{ integration, changed }`: the integration described
as `status` describes it, after the removal. No other entry, integration or provider connection is touched or read.

## 2. The closed answers: nothing beyond the id asked

| Case | Answer |
|---|---|
| The entry existed and is now removed | `changed: true`, `state: "available"` |
| No entry for that id: never connected, or already disconnected | `changed: false`, `state: "available"` |
| An id the registry does not hold | `not_found` (the registry is public through `list`; this says nothing about credentials) |
| No secret backend in the composition (production until the PV-N0c-2 flip) | `changed: false`, `state: "available"`, as `list` and `status` show every connector |
| The removal's outcome is unknown, or the entry is still there after it (§5 step 5) | `internal`, fixed text |
| The request row cannot be written | `audit_unavailable`, nothing changed |
| The result row cannot be written | `audit_unavailable`; the removal stands |

- **Never connected and already disconnected look the same:** both are `changed: false` with `state: "available"`, the same
  bytes. The answer carries no other integration, no count, no backend name, no timestamp and no metadata of the removed entry.
- **Refusal vocabulary:** only the contract's existing reasons (`not_found`, `audit_unavailable`); `internal` and `cancelled`
  are outcome names mapped to `E_INTERNAL` and `E_CANCELLED` (`wire.ts`), not new `details.reason` values.
- "Write nothing" in this note means no `integration.disconnect` row; the pipeline's own `policy.decision` and `rpc.execute`
  rows are written as for every call.

### 2.1 Idempotency: required, with replay

The planned spec changes from `none` to **`required`** in this pull request (its pin in `contracts-integrations.test.ts`
follows). **Why:** with `none`, a retry after a lost answer is a new destructive call. Schedule: disconnect removes credential
A and its answer is lost; another window connects again and stores B; the retry, with the same logical intent, removes B. With
`required`, the retry with the same key replays the stored answer and never runs the handler again.

- **Replay returns the original result**, `{ integration, changed }` as it was answered, not the current status. After a replay,
  a retry or any ambiguous failure, the UI asks `status` before it shows the current connection state.
- **A new intent uses a new key** and behaves as §2 says (`changed: false` if nothing is stored).
- **Scope and retention: a key is not a permanent tombstone.** Replay holds only for the identical actor, workspace, contract,
  version, method and key with the same request hash (a reused key with another payload is `E_IDEMPOTENCY_CONFLICT`), and only
  while the row is retained by the daemon's idempotency store (`docs/packages/daemon.md`): a completed row expires 24 h of
  daemon uptime after it settled and may be evicted earlier under the per-actor quota (1,000 rows); an unknown row is kept 7 days
  and never evicted. After expiry or eviction the key is forgotten and the same key runs the handler again, exactly like a fresh
  key: it removes whatever is stored NOW, a credential connected in between included. The credential is Space-scoped, but the
  key is workspace-scoped, so the same key from another workspace is a new call too.
- **What the UI does about it:** it retries a lost disconnect only within its own bounded retry window (one retry, within the
  same session and workspace, well inside the 24 h retention); it never silently resumes an older, forgotten or differently
  scoped disconnect intent. Past that, it asks `status` first and shows the state; a disconnect after that is a new user action
  with a new key. A status refresh AFTER a forgotten-key retry cannot undo it, so the refresh comes before any retry the UI
  cannot prove is retained. No stronger guarantee (a persistent intent record or a precondition on the entry's identity) is
  designed here; if one is wanted, PV-N2a or the integrations UI ticket names it.
- **A failure after the removal may have happened keeps the key.** Today `execute.ts` marks a key "effect possible" only for an
  abort or a returned result; a handler that throws (`internal`, `audit_unavailable`) after the remove has the key abandoned, so a
  retry with the same key would run again. Slice 2 adds the mechanism: the handler's refusal carries "effect possible" once step 3
  of §5 has run, and the pipeline then marks the key unknown (`markUnknown`) instead of abandoning it. A retry with that key is
  then refused as unknown; the caller asks `status` and uses a new key for a new intent. A refusal before step 3 (no row, unknown
  id) abandons the key as today.

## 3. The per-integration lifecycle

The integrations service keeps, per integration id, one in-memory lifecycle record (fresh in each process):
`{ generation, disconnecting, controllers }`. It is the one authority that disconnect, reads, connect and refresh consult.

### 3.1 Disconnect's linearization point

After the request row is written (§5 step 2), disconnect performs ONE synchronous step, with no `await` inside it: set
`disconnecting`, raise `generation`, abort every controller registered under the id. That step is the linearization point:
every read or token commit that has not passed its fence by then cannot use the old credential. `disconnecting` is cleared
only when the removal settles (success or failure); `generation` is never lowered or restored, also after a failure, so a read
or flow that began before stays invalid.

### 3.2 The read's fences

A read (`net-read-slice.md` §4) registers its own LIFECYCLE controller (not linked to the caller's signal) and takes
`generation` when it starts. Two causes stay apart:

- **Invalidation** (`disconnecting` set, the generation changed, or the lifecycle controller aborted by disconnect): the read is
  refused `not_connected`.
- **Caller cancellation** (the caller's signal aborted, nothing invalidated): exactly the established outcome of
  `net-read-slice.md` §4.1, `cancelled` (`E_CANCELLED`), with its rows (no rows before step 6; after it, the request row
  `cancelled` with `bytesOut` 0), and the epilogue's rule that keeps `cancelled` when the row cannot be written. The existing
  cancellation tests stay as they are.
- **Both** (the caller cancelled and a disconnect ran): `cancelled`, since the caller is gone; nothing is sent either way.

The send gets one signal that aborts on either (`AbortSignal.any` of the caller's and the lifecycle's); after it fails, the cause
is read from the two signals separately, never from the combined one. The fences:

1. **At the start**, before step 4: a read that starts while a removal is pending is refused at once (no reveal, no row). This
   closes the schedule where a read that started after the raise would reveal the not-yet-removed entry and send after the
   disconnect answered.
2. **When the reveal resolves**, before step 5: the reveal was in flight across the linearization point. One credential row,
   `failure`, reason `not_connected`; the token is dropped unregistered and unused.
3. **Immediately before `sendAuthorized`**, synchronous through the call: the egress point. Steps 6 and 7 run without an `await`
   between them today, so this fence and fence 2 see the same state; it stays as the last check so a later `await` added
   between them cannot open a gap. A refusal here writes the request row `not_connected` with `bytesOut` 0.
4. **During the send:** the abort reaches the client (`aborted`); the read is answered `not_connected` when the lifecycle
   aborted it and `cancelled` when the caller did. A read already on the
   wire (the client has begun writing the request after the TLS handshake) is not recalled: its bytes may reach the service with
   the old credential. Reads are `GET` or `HEAD` only. **Residual RR-109** (§8).

A read's controller is removed from the record on every exit path. Reads of other integrations never look at this record.

### 3.3 A read after the disconnect

It starts with `disconnecting` clear and the new generation, reveals, and finds no entry: the vault answers `not_found`, the read
is `not_connected` with one `failure` credential row, as for a never-connected integration. After a FAILED removal the entry
may remain, and a read that starts after the failure settled proceeds against it: that is the stated failure policy (the user
may disconnect again; nothing is retried).

### 3.4 Connect and refresh: the commit fence (a requirement on PV-N2a)

The vault serializes only operations that have been submitted to it; a connect that is still polling for a token, or a refresh
waiting for the token endpoint, has submitted nothing. So PV-N2a must:

- **register** each pending connect or refresh flow in the lifecycle record (its controller, so disconnect's step aborts it) and
  take `generation` when the flow starts;
- **fence the commit:** immediately before `vault.store`, under a per-integration lifecycle lock that disconnect also holds
  from its synchronous step until its removal settles, check that `disconnecting` is clear, the generation is unchanged and the
  flow is not cancelled; a stale completion stores nothing and never publishes `connected`;
- let a connect that STARTS after the disconnect settled proceed normally;
- treat its own rules for invalidating reads on a successful rotation as additional to this check, not a replacement.

Tests in PV-N2a: a deferred token and a deferred refresh that complete after a disconnect store nothing; a fresh connect after
it stores; mutants removing the whole commit fence, or checking it before the last `await` only, must fail them.

**The generation comparison in the commit fence, on its own,** is equivalent for these disconnect-only schedules too: disconnect
aborts every registered flow, and the fence's cancellation check then refuses the stale commit with or without the comparison. It
stays as defence in depth and is listed as a documented equivalent, not a kill. **PV-N2a must revisit this** when it fixes the
rotation policy: if a successful rotation raises the generation WITHOUT aborting older reads or flows, that is a generation-only
invalidation path, and PV-N2a adds its schedule (an older flow completing after a rotation) and the isolated comparison mutant,
which must then fail it. No kill is manufactured by disabling the cancellation check in a fixture.

## 4. The tier: 1, user-only, no native confirmation

- The row is `userRule(1)`: the user actor only. Plugins, workers and web clients cannot call it: absent from the plugin
  allow-list and from `WEB_ALLOWED` (pinned, §9). Trust `none`, like `status`; the handler still checks the desktop user and the
  registered project, as the other integrations handlers do. An untrusted project can still lower privilege.
- **Why no native confirmation**, although it deletes a stored credential: it only lowers privilege. It is reversible by
  connecting again, and connecting is tier 4 with main's native dialog (the strong step is on the way back in, not out). No data
  is lost beyond the credential itself. The worst a compromised renderer can do with it (renderer equals user, threat model
  A10) is disconnect an integration the user then reconnects: a denial of service against the user's own connection, not an
  escalation. Native confirmation starts at tier 4 (ADR 0003 D4).
- **The user message after a disconnect** (the integrations UI, not the daemon: the answer carries no text) says that Axis has
  forgotten the credential and that the service may still hold the grant, with where to revoke it (the connector's declared
  revocation page, a registry field PV-N3 names). Until PV-N2 revokes at the service, the message is the only mitigation of
  RR-108. The UI ticket that first renders disconnect must show it and pin the text's presence.

## 5. Order of the steps, and the audit rows

1. Parse; the user rule; the connector lookup (`not_found`). With no vault: answer as §2; no `integration.disconnect` row.
2. **The request row, before anything changes:** `integration.disconnect`, actor `user`, target `integration:<id>`, outcome
   `success`, payload `{ integrationId, projectId, actorKind: "user", phase: "requested" }`. If it cannot be written: refused
   `audit_unavailable`, nothing changed (no generation raised, no controller aborted, nothing removed); the key is abandoned.
3. Take the per-integration lifecycle lock; the synchronous step of §3.1. From here a refusal carries "effect possible" (§2.1).
4. `vault.remove("integration:<id>")`, serialized per name in the vault, raced against the method's 10 s timeout:
   - **In production it settles within the bound:** the broker backend's `remove` is a control request the daemon's client
     rejects at 10 s (its `fast` timeout), and main answers it within its 5 s budget. So `disconnecting` clears within about 10 s.
   - **If the timeout wins,** the handler answers `internal` with "effect possible" (the key is marked unknown, §2.1), and its
     result row is written with reason `internal` and no `changed`. It does NOT clear `disconnecting` or release the lock: both
     stay until the remove actually settles (fail closed: reads are refused `not_connected`, a connect commit waits). When the
     late remove settles, `disconnecting` clears; nothing is answered or written again. The bound (8 s, inside the method's 10 s
     timeout, pinned) includes any wait for the lock: a disconnect that gives up while it still waits never starts its own
     work, so no removal runs later unobserved.
   - **A requirement on every `SecretBackend`:** each operation settles within a bound. A backend that breaks it (none in
     production) leaves that one integration refused until the daemon restarts, which resets the in-memory record; no other
     integration is affected.
   - **What the user sees:** the disconnect answers `internal` within 10 s; reads answer `not_connected`; `status` shows what the
     backend reports, or `internal`. The UI refreshes `status` before it shows the state.
5. **Reconcile:** if `remove` threw, the outcome is unknown. If it returned, the metadata is read (`vault.info`, no decrypt): an
   entry still present (the vault can return `false` while the entry remains), or a failed read, is `internal`, never an
   `available` answer.
6. Clear `disconnecting`; release the lock.
7. **The result row, attempted on every settled removal, exceptions included:** `integration.disconnect`, outcome `success` or
   `failure`, payload `{ integrationId, projectId, actorKind: "user", phase: "done", reason }` and, ONLY when `reason` is `ok`,
   `changed` (the boolean `remove` returned). For `reason: "internal"` there is no `changed` key: the change is unknown, and no
   value is derived from an earlier metadata read. If the row cannot be written, the answer is `audit_unavailable` (the removal
   stands; the key is kept as unknown), except when the outcome is already unknown: then `internal` is answered whether or not
   the row was written, since both keep the key unknown.
8. Describe and answer (§2).

- **Allowed keys and values** (pinned): `integrationId` (a registry id), `projectId`, `actorKind: "user"`, `phase`
  (`requested` | `done`), `reason` (`ok` | `internal`), `changed` (boolean, with `ok` only). Never a token, a header, a backend
  name, an entry's metadata, another integration, or an error text. The keys join the audit allowlist with the handler.
- **Rows go through the composition's sealed composer writer**, like the read rows, so a disconnect after the shutdown seal is
  refused `audit_unavailable` at step 2, before it changes anything.
- **After a crash** between the two rows, a `requested` row without its `done` row means "outcome unknown", never a completed
  removal. Recovery is the user's next `status` and, if needed, a new disconnect.
- **Two overlapping disconnects** each write their own pair and answer from their own `remove`: `true` then `false`. Their
  steps of §3.1 run in turn under the lock; the second raises the generation again.

## 6. Contracts and policy rows that move

- `packages/protocol/src/integrations.ts`: `disconnect`'s idempotency becomes `required` (this pull request, with its pin).
- `packages/protocol/src/contracts.ts` (slice 2): `disconnect` moves from the `plannedContracts` entry of `axis.integrations/1`
  to its `contracts` entry (now `list`, `status`, `read`, `disconnect`). `connect` and `write` stay planned; `axis.net/1` stays
  wholly planned. "A method is never in both tables" keeps holding.
- `packages/daemon-host/src/policy/planned.ts` to `policy/rules.ts` (slice 2): `"axis.integrations/1.disconnect": userRule(1)`,
  the same tier, so no relaxation; `connect` (4) and `write` (3) stay planned.
- **Pins (as DC-3c did for `axis.terminals/1`):** the coverage check refuses a composition in which `disconnect` is served but
  its handler is withheld (`withholdHandlers`), and `coverageProblems` is non-empty when its policy row is removed;
  `lookupMethod` finds `disconnect` and still returns `undefined` for `connect` and `write`; the daemon answers
  `E_METHOD_NOT_FOUND` for those two; plugin and web callers are refused for `disconnect`; a desktop user at tier 1 gets no
  native challenge.

## 7. Concurrency with the other methods

- **Disconnect and disconnect:** §5's last bullet.
- **Disconnect and read:** §3.1 to §3.3.
- **Disconnect and connect or refresh:** §3.4. The vault's per-name serialization covers only submitted vault operations.
- **Disconnect and status or list:** metadata only; they see the entry or its absence, never a half state.

## 8. Residuals

Ids checked against main and every open branch right before the push (main's highest is RR-101; open notes take RR-102 to
RR-107; RR-107 is on main). Register rows are added with this note, after RR-107 (RR-102 to RR-106 land with their own
notes):

| ID | Residual | Risk | Owner | Ticket | Gate | Status |
|---|---|---|---|---|---|---|
| RR-108 | Disconnect removes the credential from Axis only: the service keeps the grant (the token stays valid there until it expires or the user revokes it), because revocation needs PV-N2's token endpoint. The user message after a disconnect says so and where to revoke. | Low | daemon | PV-N2-disc | 4a | Accepted until PV-N2 revokes at disconnect |
| RR-109 | A read already on the wire when a disconnect begins is aborted but not recalled: its request may reach the service with the old credential. Reads are `GET`/`HEAD` only. Any later read is stopped by the fences of §3.2. | Low | daemon | PV-N2-disc | 4a | Accepted |

## 9. Tests (slice 2)

The fake backend gets deferred `get` and `remove` (each resolved by the test), so each schedule below is driven to the exact
point, not by a delay.

- **Answers:** each row of §2, with the bytes of "never connected" and "already disconnected" compared equal; `not_found` for
  an unknown id; the backend's operations list holds only `integration:<id>`; no `integration.disconnect` row without a backend.
- **Audit:** the request row precedes the remove; an unwritable request row changes nothing (generation, controllers, entry);
  an unwritable result row answers `audit_unavailable` with the entry gone and the key kept unknown; the payload holds only §5's
  keys and values; `remove` throwing before and after it deleted the record gives `internal` and a `done` row with no `changed`;
  `remove` returning `false` while the metadata still shows the entry gives `internal`, never `available`.
- **Reads, schedule by schedule**, each checking every sink for the canary (`net-read-slice.md` §8), the controllers emptied and
  their listeners removed afterwards, and a second integration (the test registry) still usable:
  - S1: disconnect settled, then a read: `not_connected`, one failure credential row, nothing sent;
  - S2: a read's reveal deferred, disconnect runs and its remove settles, THEN the reveal resolves (so `disconnecting` is
    already clear): fence 2, one failure credential row `not_connected`, nothing sent;
  - S3: disconnect's remove deferred, a NEW read starts, its reveal would return the old entry: fence 1 refuses it, no row,
    nothing sent, also after the remove resolves;
  - S4: the server holds the response, disconnect runs: aborted, `not_connected`, the server saw exactly one request (RR-109);
  - S5: a failed remove, then a read: proceeds against the remaining entry (the stated policy).
- **Idempotency:** a lost successful answer, a reconnect through the test seam, then the same-key retry: the replacement
  credential is kept and the original answer replayed; two parallel calls with one key run the handler once; a result-row
  failure, then the same-key retry: refused as unknown, the handler not run again. Boundaries beside the retained-key positive
  control: after the completed row's expiry (injected uptime) and after its eviction (a quota of 1), the same key runs again; the
  same key from another workspace runs again.
- **Caller cancellation stays distinct:** the existing cancellation tests unchanged, plus a caller cancel while the reveal is
  deferred: `cancelled`, not `not_connected`; and a caller cancel after the credential row: the request row `cancelled`.
- **A hung remove:** a remove that never settles: the disconnect answers `internal` at the timeout with the key unknown, reads
  stay `not_connected` while it hangs, and once the test settles it, `disconnecting` clears and a read proceeds as §3.3 says.
- **Pins:** §6, and §4's caller refusals.
- **Slice canary:** connect through the fake backend, read, disconnect, then `status` is `available` and a read is
  `not_connected`; every sink free of the canary.
- **Mutants**, each required to fail a test: fence 1 removed (S3); `disconnecting` never set (S3); fence 2 removed (S2); the
  abort fan-out removed (S4); the wrong integration's controllers aborted (the second-integration check); controller cleanup
  omitted; the request row moved after the remove; the result row's failure ignored; `changed` hardcoded or taken from another
  call; `changed` written for `internal`; another entry removed; idempotency back to `none`; the key abandoned after an effect;
  the rule's tier lowered to 0 or the user rule widened; the method served without its policy row; `disconnecting` cleared at
  the timeout instead of at settlement (the hung-remove test); the lifecycle controller linked to the caller's signal, or the
  cause read from the combined signal (the caller-cancel tests).
- **The generation check of the read fences, on its own,** is equivalent under the disconnect-only invariant: every raise is
  accompanied by the abort fan-out, and fence 1 covers reads that start later, so removing only the generation comparison
  changes no outcome of S1 to S5. It is listed as a documented equivalent, not a kill. The combined mutant (generation check
  AND abort fan-out removed) must fail S2. The generation is independently required by PV-N2a's commit fence (§3.4), whose
  tests kill its removal there.
- **Review:** an independent design review of this note; an independent security review of the handler.
