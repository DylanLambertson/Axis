# Disconnecting an integration (ticket PV-N2-disc)

- **Status:** proposed (docs only). The contract the `axis.integrations/1.disconnect` handler is built and reviewed against.
- **Builder:** PV-N2-disc. Slice 1 is this note; slice 2 is the handler, the moved rows and the tests (§9).
- **Scope:** disconnect only. Connect, the device-code flow, refresh, scope recording and token revocation at the service stay
  PV-N2 (`product-vision-v2-tickets.md` §5.1). This note changes no planned contract shape.
- **Related:** `docs/design/net-read-slice.md` (the read flow, its steps and §4.1 cancel; §9 listed disconnect as "without
  PV-N2"); `docs/adr/0009-integrations-and-credential-proxy.md`; `packages/protocol/src/integrations.ts` (the planned
  `disconnect` spec: `write`, tier 1, idempotency `none`, 10 s); `packages/vault/src/vault.ts` (`remove`, serialized per name);
  `docs/design/secret-broker.md` (the backend under the vault in production).

## 1. What disconnect does

`axis.integrations/1.disconnect { projectId, integrationId }` removes the vault entry `integration:<id>` (Space scope, one
entry per integration) and answers `{ integration, changed }`, the integration described exactly as `status` describes it,
after the removal. No other entry, integration or provider connection is touched or read.

## 2. The closed answers: nothing beyond the id asked

| Case | Answer |
|---|---|
| The entry existed and is now removed | `changed: true`, `state: "available"` |
| No entry for that id: never connected, or already disconnected | `changed: false`, `state: "available"` |
| An id the registry does not hold | `not_found` (the registry is public through `list`; this says nothing about credentials) |
| No secret backend in the composition (production until the PV-N0c-2 flip) | `changed: false`, `state: "available"`, as `list` and `status` show every connector |
| The backend fails during the remove | `internal`, fixed text (the entry may or may not be gone; the next `status` tells) |
| The audit row cannot be written | `audit_unavailable` (§5) |

- **Never connected and already disconnected look the same:** both are `changed: false` with `state: "available"`, the same
  bytes. The answer carries no other integration, no count, no backend name, no timestamp and no metadata of the removed entry.
- **Idempotency.** The planned spec says idempotency `none`, and this note keeps it: disconnect is idempotent by its result, not
  by a key. A repeat converges on the same state: the first answers `changed: true`, every later one `changed: false`. There is
  no key to replay; a retried request after a lost answer gets `changed: false` and the same `state`, which is the truth. A key
  would add a replay cache for an operation whose repeat is already harmless. (A reviewer who wants key replay semantics anyway
  changes the planned spec to `required`; the handler then replays the stored answer for the same key, and a new key behaves as
  above.)
- **Refusal vocabulary:** only the contract's existing reasons (`not_found`, `audit_unavailable`) plus `internal` and
  `cancelled` (`net-read-slice.md` §4, `wire.ts`). No new reason is added.

## 3. Reads in flight, and the credential generation

A read (`net-read-slice.md` §4) reveals the token at step 4, registers it at step 5, writes the success credential row at step 6
and sends at step 7. A disconnect can arrive at any point.

- **The generation.** The integrations service keeps, per integration id, an in-memory counter (starting at 0 in each process).
  A read takes the current value when it starts, before step 4. Disconnect raises it before it removes anything (§5 order).
- **The check at the egress point.** Immediately before `sendAuthorized` (step 7, after `authorize` built the request and
  before the call), the read compares its value with the current one. If they differ, the read is refused `not_connected`:
  nothing is sent, and the epilogue writes its request row with reason `not_connected` and `bytesOut` 0. The `Credential` and
  `AuthorizedRequest` are dropped unsent, as for an abort before step 7.
- **The abort.** Each read in flight registers an abort controller under its integration id, linked to the caller's signal.
  Disconnect, after raising the generation, aborts every controller of that id. A read still before step 7 then stops at its
  next signal check; a read inside `sendAuthorized` is aborted by the client (`aborted`). A read whose generation changed is
  answered `not_connected` whichever of the two stopped it, so the caller sees one reason for "disconnected under me".
- **What is NOT recalled:** a read already on the wire (the client has begun writing the request after the TLS handshake). The
  abort destroys the socket, but bytes already written may have reached the service, which may act on the request with the old
  credential. Reads are `GET` or `HEAD` only, so no write is made by it; the credential was nevertheless used once after
  disconnect began. **Residual RR-109** (§8).
- **Reads after the disconnect** take the new generation and reveal again: the entry is gone, so the vault answers `not_found`
  and the read is `not_connected`, as for a never-connected integration.
- **A failed remove** (`internal`): the generation was raised and the reads in flight were stopped; the entry may remain, and
  later reads proceed against it. Nothing is retried; the user may disconnect again.

## 4. The tier: 1, user-only, no native confirmation

- The row is `userRule(1)`: the user actor only. Plugins, workers and web clients cannot call it: absent from the plugin
  allow-list and from `WEB_ALLOWED` (pinned, §9). Trust: `none`, like `status`; it sends nothing and reveals nothing.
- **Why no native confirmation**, although it deletes a stored credential: it only lowers privilege. It is reversible by
  connecting again, and connecting is tier 4 with main's native dialog (the strong step is on the way back in, not out). No data
  is lost beyond the credential itself: no project, journal or integration data is removed. The worst a compromised renderer
  can do with it (renderer equals user, threat model A10) is disconnect an integration the user then reconnects: a denial of
  service against the user's own connection, not an escalation. Native confirmation starts at tier 4 (ADR 0003 D4).
- **The user message after a disconnect** (the integrations UI, not the daemon: the answer carries no text) says that Axis has
  forgotten the credential and that the service may still hold the grant, with where to revoke it (the connector's declared
  revocation page, a registry field PV-N3 names). Until PV-N2 revokes at the service, the message is the only mitigation of
  RR-108. The UI ticket that first renders disconnect must show it; the integrations UI test pins the text's presence.

## 5. Order of the steps, and the audit rows

1. Parse; the user rule; the connector lookup (`not_found`). With no vault: answer as §2, write nothing.
2. **The request row, before anything changes:** `integration.disconnect`, actor `user`, target `integration:<id>`, outcome
   `success`, payload `{ integrationId, projectId, actorKind: "user", phase: "requested" }`. If it cannot be written: refused
   `audit_unavailable`, nothing changed (no generation raised, no read aborted, nothing removed).
3. Raise the generation; abort the reads in flight of that id (§3).
4. `vault.remove("integration:<id>")` (serialized per name in the vault, so two disconnects, or a disconnect and a later
   connect, cannot interleave on the entry).
5. **The result row:** `integration.disconnect`, outcome `success` or `failure`, payload `{ integrationId, projectId,
   actorKind: "user", phase: "done", reason: "ok" | "internal", changed }`. If it cannot be written, the answer is
   `audit_unavailable` (the removal stands; `status` shows it), as the read's epilogue discards a result it could not record.
6. Describe and answer (§2).

- **What the rows carry:** the closed integration id, the project id, the phase, the closed reason and `changed`. Never a
  token, a header, a backend name, an entry's metadata, another integration, or an error text. `changed` speaks only of the id
  asked. The payload keys are added to the audit allowlist with the handler, as `net-read-slice.md` §5 did for the read rows.
- Each row goes through the composition's sealed composer writer, like the read rows, so a disconnect during shutdown after the
  seal is refused `audit_unavailable` before it changes anything.

## 6. Contracts and policy rows that move

- `packages/protocol/src/contracts.ts`: `disconnect` moves from the `plannedContracts` entry of `axis.integrations/1` to its
  `contracts` entry (now `list`, `status`, `read`, `disconnect`). `connect` and `write` stay planned; `axis.net/1` stays wholly
  planned. "A method is never in both tables" keeps holding.
- `packages/daemon-host/src/policy/planned.ts` to `policy/rules.ts`: `"axis.integrations/1.disconnect": userRule(1)`, the same
  tier, so no relaxation; `connect` (4) and `write` (3) stay planned.
- **Pins (as DC-3c did for `axis.terminals/1`):** the coverage check refuses a composition in which `disconnect` is served but
  its handler is withheld (`withholdHandlers`), and `coverageProblems` is non-empty when its policy row is removed;
  `lookupMethod` finds `disconnect` and still returns `undefined` for `connect` and `write`; the daemon answers
  `E_METHOD_NOT_FOUND` for those two; plugin and web callers are refused for `disconnect`.

## 7. Concurrency with the other methods

- **Disconnect and disconnect:** the vault serializes `remove` per name; the second answers `changed: false`.
- **Disconnect and read:** §3. The reveal is not ordered against the remove by the vault; the generation and the check at the
  egress point are what order them.
- **Disconnect and connect** (PV-N2): connect must also raise or check the generation, so a token stored after a disconnect is
  never used by a read that began before it. PV-N2's design states this; the vault's per-name serialization orders the writes.
- **Disconnect and status or list:** metadata only; they see the entry or its absence, never a half state.

## 8. Residuals

Ids re-checked against main and every open branch right before the push (main's highest is RR-101; open notes take RR-102 to
RR-107). Register rows are added with this note, after RR-101 (RR-102 to RR-107 land with their own notes):

| ID | Residual | Risk | Owner | Ticket | Gate | Status |
|---|---|---|---|---|---|---|
| RR-108 | Disconnect removes the credential from Axis only: the service keeps the grant (the token stays valid there until it expires or the user revokes it), because revocation needs PV-N2's token endpoint. The user message after a disconnect says so and where to revoke. | Low | daemon | PV-N2-disc | 4a | Accepted until PV-N2 revokes at disconnect |
| RR-109 | A read already on the wire when a disconnect begins is aborted but not recalled: its request may reach the service with the old credential. Reads are `GET`/`HEAD` only. | Low | daemon | PV-N2-disc | 4a | Accepted |

## 9. Tests (slice 2) and the review

- **Answers:** each row of §2, with the bytes of "never connected" and "already disconnected" compared equal; `not_found` for
  an unknown id; no other entry read (the fake backend's operations list holds only `integration:<id>`).
- **Order:** the request row precedes the remove; an unwritable request row changes nothing (generation, reads and entry all
  unchanged); an unwritable result row answers `audit_unavailable` with the entry gone.
- **Reads in flight** against the fake server, each checking every sink for the canary (`net-read-slice.md` §8):
  - disconnect before step 4: the read answers `not_connected`, no credential row;
  - disconnect between step 6 and the send: one credential row, a request row `not_connected` with `bytesOut` 0, the server
    sees nothing;
  - disconnect while the server holds the response: the read is aborted, answered `not_connected`; the server saw one request
    (RR-109's case, asserted as such);
  - a read started after the disconnect: `not_connected`.
- **Pins:** §6, and §4's caller refusals.
- **Slice canary:** connect through the fake backend, read, disconnect, then `status` is `available` and a read is
  `not_connected`; every sink free of the canary.
- **Mutants**, each required to fail a test: the generation check removed; the check moved after `sendAuthorized`; the abort
  removed; the request row moved after the remove; the result row's failure ignored; `changed` from the wrong source; another
  entry removed; the rule's tier lowered to 0 or the user-only rule widened; the method served without its policy row.
- **Review:** Codex on this note; Opus on the handler (it removes a credential and races with reads).
