# The terminal data broker (DC-3b)

- **Status:** Proposed. Security review, round 4.
- **Builds on:**
  - DC-3a (`terminals-contract.md`): the registry, `attach`, the grant in the pty process;
  - DC-3c (`terminal-trust-revocation.md`): the routing, the five-part capability whose fifth part this note provides, the lifecycle matrix;
  - OS-3 (`own-shell-main-seam.md`): main's seam, the sender-first checks, the signed window epochs the host enforces, `window.gone`, the reply helper (section 5, merged as OS-3.2a), and the acknowledged pty hand-over by generation (OS-3h, section 3a, merged).
- **Closes:** the DC-3a/DC-3c residual "`conn` is a name the caller gives". After this note a data connection exists only when main minted it for one window epoch, the pty process confirmed it served it, and only that window epoch can attach with it.
- **Not here:**
  - the terminal module in the shell (OS-16);
  - the native pty (OS-3p).

## 1. Who does what

| Party | Does | Never does |
|---|---|---|
| Main (`apps/desktop/main`) | checks the sender, bounds the asks, mints `conn`, announces it to the daemon, posts the pty end after the daemon's first acknowledgement, answers the renderer only after the daemon's second (the pty process served it), through the reply helper | decide a grant, read terminal data, keep a transferred port end, log `conn` |
| Daemon | binds `conn` to `{ windowId, windowEpoch }`, tracks each window's current epoch, decides `attach` (tier 2, policy, audit, the DC-3c reads), retires conns | see a port, mint a `conn` |
| Pty process | serves a data port under its `conn` name once, reports each hand-over served or refused, retires a name on `drop-conn` (served or not), grants only on the daemon's control channel | accept a grant or a drop from a data channel, serve a retired name |
| Renderer | asks main for a port for a terminal, then attaches it over its own daemon connection | name a `conn`, see the other end |

## 2. The flow

1. **The ask.** The renderer calls the pinned preload's existing `terminalPort(nonce, terminalId)`. It sends `axis:terminalPort { nonce, terminalId }` (`preload-contract.ts`, `parseTerminalPort`); the preload and its pin do not change.
   - Main's handler runs the registry's sender check first, before it parses the payload (`admit` in `renderer-ipc.ts`). The sender must be the window's current main-frame document. A bad sender gets nothing.
   - **Bounds before anything is announced** (section 4.3): at most 4 asks pending per window and 64 in total, the window's rate bucket, and the window's lifetime quota. Past any of them the ask is refused at once.
   - `nonce` and `terminalId` are checked by the contract parser. They are carried only so the renderer can match the answer; main grants nothing.
2. **The mint.** Main makes `conn` from `crypto.randomBytes(16)`: `c_` followed by 32 hex characters. It is a capability:
   - never in an audit row, a log line or an error;
   - never sent to any process but the daemon (the announcement) and the pty process (the port's name);
   - returned only to the one renderer document that asked.
3. **The announcement, BEFORE any port moves.** Main reads `registry.epochOf(windowId)` (undefined: refused) and sends the daemon, on its control channel, `{ type: "terminal.conn", requestId, conn, windowId, windowEpoch, ptyInstance }` (section 4.4), a new supervisor-to-daemon message with a strict schema. The daemon records an `announced` entry (section 4) and answers `{ type: "terminal.conn.result", requestId, ok }`.
4. **The hand-over, after the first acknowledgement.** Main creates a `MessageChannelMain` and posts one end to the pty process as the existing `{ type: "pty-data", conn }`, unchanged. It keeps the other end.
5. **The adoption report.** The pty process answers every `pty-data` on its control channel: `{ t: "conn-served", conn }` when it served the name, `{ t: "conn-refused", conn, code }` when it closed the port (`reused`, `retired` or `exhausted`, section 5). The daemon moves the entry to `served`, or ends it, and answers main `{ type: "terminal.conn.ready", requestId, ok }`.
6. **The answer, after the second acknowledgement.** Only on `ready` with `ok: true`, main answers the renderer through the reply helper on the existing `axis:terminalPortResult`: `{ nonce, conn }` with the kept end in the event's ports. The helper re-checks at post time that the frame still holds the sending document and that it is the window's current one, in the epoch the conn was announced for. If it does not post, main closes the kept end and sends `terminal.conn.drop`.
7. **The grant.** The renderer calls `axis.terminals/1.attach { terminalId, conn }` over its own daemon connection: tier 2, the policy row, the DC-3c both-subject reads, the journal trust read. The final admission (section 4.2) is synchronous with the `grant` to the pty process.

**Why the grant stays with `attach`:** the daemon decides on one reviewed path, with its policy, audit and revocation reads. Main never asks the daemon to grant, and the pty process never grants without the daemon.

**One viewer per terminal.** The pty process keeps one grant and one owner per terminal (DC-3a). A second window attaching the same terminal moves it: the earlier viewer can no longer read, write or resize it, and dropping the earlier window's conn does not touch the new viewer. Two windows never view one terminal at once.

## 3. Failure paths: nothing half-made reaches a renderer

Each ask has one settlement: the first of `ready`, a refusal, the 5 s timer, the window's epoch ending, or the daemon's control channel closing settles it, and every later event for that `requestId` is ignored. A `result` or `ready` arriving after the timer or after a drop creates no channel and posts nothing; a timer cancelled by `ready` cannot undo it.

| What fails | Main does | The daemon and the pty process |
|---|---|---|
| No `result`, or no `ready`, within **5 s** in total; or either says `ok: false` | closes every end it still holds; answers the renderer a closed refusal (`not_available`, or `exhausted`) through the reply helper | main sends `{ type: "terminal.conn.drop", conn }`; the daemon ends the entry through the retire routine (section 5): `drop-conn` to the pty process, which retires the name even if no port arrived yet |
| Posting the pty end throws | closes both ends it holds; answers a closed refusal | as above |
| The reply helper does not post (the document changed or the epoch ended during the wait) | closes the kept end, which the pty process sees as a closed data channel | as above, and `conn-closed` from the pty process is harmless after it |
| The window's epoch ends between the ask and the answer | posts nothing to the gone document; closes the kept end | `window.gone` ends every conn of that epoch and earlier (section 5) |
| The daemon's control channel is down, or closes during the wait | answers a closed refusal at once; closes every end it holds | a restarted daemon has no entry; section 5.1 drops any name it does not know |

In every row no port reaches the renderer, a binding that may exist is retired at the daemon and the pty process, and the daemon's counts are reclaimed.

## 4. The daemon's conn table

### 4.1 Entries and the current epoch

- **An entry:** `conn` mapped to `{ windowId, windowEpoch, state }`, `state` being `announced` or `served`.
- **The window's current epoch,** a watermark per window kept beside OS-3.2a's ended marks (`window-epochs.ts`, the same bound of 4096 windows). It only rises. It advances on:
  - a verified, accepted connect identity's `windowEpoch` (after the signature and the ended-mark check);
  - a `terminal.conn`'s `windowEpoch` from main;
  - `window.gone { windowId, epoch }`, to `epoch + 1`.

  A stale identity or message never moves it back.
- **When it advances,** the daemon retires, synchronously and through the one retire routine of section 5, every entry of that window with an older epoch. A lost `window.gone` therefore ends the old epoch's viewers at the first newer-epoch observation, whichever comes first: a newer connect before a new ask, or a newer `terminal.conn` before the connect.
- **`terminal.conn` is refused** for an epoch at or below the window's ended mark, or below its current epoch. A `conn` already in the table, or already retired, is refused and never rebinds its entry.
- Entries come only from `terminal.conn` on the control channel, which only main can write (section 6). The schema is strict: unknown keys, a bad `requestId`, `windowId` or `windowEpoch` (a safe integer from 1), or a `conn` off the pattern are refused, and a refusal never contains the `conn`.

**What the epochs guarantee, exactly:** a new document can never use an old conn, because `attach` requires the caller's signed epoch to equal both the entry's and the window's current one. Authority that an ended document still holds (a retained or transferred port) ends when the daemon processes a reliable observation that its epoch ended: `window.gone`, which main sends on its ordered control channel, or a newer epoch. A notification main never sent and no later epoch is not detected by equality; it would need a leased conn, which this note does not add.

### 4.2 What `attach` checks

The admission reads, in one synchronous block that ends with the `grant` sent to the pty process, after every await:
- the call's signal is not aborted (OS-3.2a's `closeSessions` aborts an ended session's in-flight calls, so a gated attach stops before its side effect);
- the caller is a desktop identity WITH a `windowEpoch` (an epoch-less identity, RR-101's case, is refused `not_found` for attach: terminals do not inherit that residual), and its epoch is not ended;
- an entry for the `conn`, `served`, for the caller's `windowId`, with `windowEpoch` equal to the caller's AND to the window's current epoch;
- the DC-3a and DC-3c reads (the terminal is `open`, both subjects, the journal trust).

Otherwise `not_found`. A grant for an epoch that `window.gone` already ended is refused here even if its session was not yet closed.

### 4.3 Bounds

- **Live entries:** at most 32 per window and 512 in total, `announced` ones included. Past either, `terminal.conn` answers `ok: false`; a retired entry gives its count back, and the counts never go below zero.
- **Main's pending asks:** at most 4 per window and 64 in total, reserved before the announcement and released at settlement, so a renderer flood cannot pile up 5 s waiters.
- **The pty process's lifetime name budget** (`DEFAULT_MAX_CONN_NAMES`, 65,536, `usedNames` in the service): every served or retired name spends one for the process's life, deliberately, so a late grant can never be claimed by a later port. It is kept: no name is ever evicted.
  - **Per-window lifetime quota:** main mints at most 1024 conns per window id over all its epochs, and the daemon counts the same in its window marks. Main never reuses a window id, so one window's churn exhausts its own quota and the asks of other windows keep working.
  - **Exhausted:** a `conn-refused` with `exhausted` latches the daemon's `exhausted` state FOR THAT PTY PROCESS INSTANCE (section 4.4). Every later `terminal.conn` for that instance answers `ok: false, code: "exhausted"`, main answers the renderer `exhausted`, and existing data channels keep working. It is logged once, without a conn.
  - **Recovery:** only a new pty process has a new budget, and only the switch to it clears the latch, and only after the old process is known exited (section 4.4). A reload never recovers: the per-window quota counts the window id over all its epochs, and a pty restart does not reset it. The shell's recovery text names the actions that work: "Restart terminals" for an exhausted pty budget, and a new window (or an app restart) for a window that spent its own quota.

### 4.4 The pty process instance and the latch

A control channel replacement (OS-3h's `generation`) and a new pty process are different events: a channel-only retry keeps the same process, its `usedNames` and its budget. So the latch is keyed by the process, not the channel.
- **The instance:** main numbers each pty process it forks, a safe integer from 1 rising for main's lifetime, and adds it to OS-3h's main-to-host `pty-control-confirmed { generation, ptyInstance }`. It arrives on `process.parentPort`, which only main writes (section 6); no renderer, plugin or pty message carries or changes it.
- **The daemon** keeps the current instance, and every entry records the instance it was announced for. `terminal.conn` carries `ptyInstance` too, and is refused (`ok: false`) unless it equals the current one. Between a replacement and the switch below there is no current instance and every `terminal.conn` is refused, so no announcement can race the clear.
- **The old process must be dead first,** for every new process: the user's restart, a crash restart and a restart after OS-3h's teardown alike. A new instance's adoption proves only that the new child and the daemon adopted a channel; it says nothing about the old child. Sending a kill, OS-3h's teardown, a settled shutdown (`PtySupervisor` reports `stopped` once the kill is sent, and catches a kill that fails) or a synthetic `onChild(false)` is NOT proof. So:
  - main keeps the old child's exact handle and pid, asks it to stop, escalates to `SIGKILL` by that exact pid after the grace, and waits for that child's own `exit` event, at most 5 s;
  - only on that `exit` does main send the daemon `{ type: "pty-instance-ended", ptyInstance }` (a new main-to-host message on `process.parentPort`, strict schema), and only after it does main fork the new process;
  - **the daemon switches to a NEW instance only when it holds `pty-instance-ended` for the previous one AND `pty-control-confirmed` for the new one.** A confirmation of a new instance while the old one has not ended leaves the latch, the old entries and their counts untouched, and `terminal.conn` refused;
  - if the old child's `exit` does not arrive in time, main does not fork, does not send `pty-instance-ended`, and tells the user "Terminals could not be restarted; quit and reopen Axis". The latch and the old charges stay, and terminal ports stay unavailable. Quitting runs OS-3's bounded quit teardown (`own-shell-main-seam.md` section 3, step 4: the daemon first, then the pty process, `SIGKILL` by exact pid, settled or timed out); it does not observe the old child's exit. That the utility processes end with main is measured on Linux only (section 3, step 7); OS-21 accepts it on the supported platforms. Reopening starts fresh app state: a new main, a new daemon with an empty table, and a new pty process.
  - **The proof is the handle's `exit`, never a pid probe,** so pid reuse cannot fake it. Main signals by the pid only while that same handle has not reported `exit`: until then the pid is still the child's. After `exit` main never signals it again.
  - **A child that cannot die** (in uninterruptible sleep, so a pending `SIGKILL` cannot act yet) gives no `exit`, and the bound above applies. Quitting Axis ends the peers it could serve: main, the daemon (which main stops at quit) and every renderer document go, so its endpoints have nobody new at the other end. The pending `SIGKILL` ends it when it leaves the sleep, and its shells' terminals close with it. Quitting does not prove that exit; the in-app barrier above is what the instance switch relies on. The next start forks a new pty process for a new daemon with an empty table. Nothing of the old one is adopted: it never had the new main's ports.
- **On the switch to a NEW instance,** synchronously:
  - the latch is cleared;
  - every entry of the old instance is removed and its counts given back, without `drop-conn`: the old process is known exited, so every endpoint it served is dead, and the new process has never seen those names, so they need no tombstone there;
  - the new process starts with an empty `usedNames` and a full budget, and its `conns` list (section 5.1) is empty.
- **Reports after the switch:** the daemon reads pty reports (`conn-served`, `conn-refused`, `conn-closed`, `conns`) only from the current control channel. A late report from the old channel cannot change the new instance's counts or latch. A count is given back exactly once, when its entry is removed, so a late `conn-closed` for a removed entry is a no-op.
- **On a confirmed adoption with the SAME instance** (a channel-only retry), the latch, the entries and the budget are kept, and section 5.1's reconciliation runs. That live process is not required to exit.
- **Main** tags each ask with the instance current at its announcement. When the instance changes before `ready`, the ask settles with a closed refusal (`not_available`) and posts nothing; a hand-over posted to the old process ends with it. Main pushes nothing to renderers: the next ask after the switch is served.
- **Who restarts:** main, only from its own native "Restart terminals" menu item with a native confirmation dialog (section 4.5), or at the next app start. No renderer message can restart the pty process or clear the latch.
- Main's per-window quota and pending bounds are main's and are not touched by a pty restart.

### 4.5 The "Restart terminals" action and its audit

It ends every live terminal and run shell, so it is recorded with the user as actor. It is a main-side native menu action with a native confirmation dialog, **not** a daemon tier-4 challenge and not `native.confirm`; attach's tier 2 is unchanged.
- **The audit writer is the daemon** (the host's one `AuditLog`). Main sends it, on `process.parentPort`, `{ type: "terminals.restart", requestId, step, outcome }`, a strict schema with closed values; the daemon writes `terminals.restart` with actor `user` (the main-origin native action) and the closed payload, through `TERMINALS_PAYLOAD_ALLOWLIST`:
  - `step: "confirm"`, `outcome: "accepted"` or `"cancelled"`: after the dialog, BEFORE any stop;
  - `step: "result"`, `outcome: "restarted"`, `"teardown_failed"` (the old `exit` never came) or `"start_failed"` (the new process was not adopted): after the switch, or after the failure;
  - the payload also carries `oldInstance`, `newInstance` (when there is one) and `terminalsEnded`, a count. Never a `conn`, a name, a path, shell text, a terminal title or a raw error.
- **The accepted row comes first.** The daemon acknowledges the `confirm` row (`{ type: "terminals.restart.result", requestId, ok }`) only after the audit log accepted it. Main stops nothing until that acknowledgement, within 2 s. Without it (no daemon, a full or failed audit log), main restarts nothing and tells the user "Terminals could not be restarted". A trace line is never a substitute for the row.
- **The result row** is sent once the outcome is known; a daemon that is down by then misses it, and its next start finds an accepted row with no result, which reads as "outcome unknown".
- Diagnostics distinguish a failed old teardown from a completed restart by these outcomes.
- **A restart nobody asked for** (a crash restart, or a restart after OS-3h's teardown) has no dialog and no `confirm` row; the old process is already dead or being torn down. On the switch, or when the switch fails, the daemon writes `pty.restarted` with the existing actor `daemon` (main is the event's source, the daemon its only writer; no new audit actor), `cause` (`crash` or `teardown`), `outcome` (`restarted`; `teardown_failed` when the old `exit` never comes; `start_failed` when the old child exited but the replacement's fork threw, the supervisor's `spawn_failed`, or its adoption never succeeded), `oldInstance`, `newInstance` (absent when no replacement was forked) and `terminalsEnded`, through the same allow-list. It needs no acknowledgement first, because no consent gates it.
- **A degraded or stopped daemon:** the daemon stays the only audit writer; main never writes the audit log. The user's restart then gets no acknowledgement, so nothing restarts. A crash restart while the daemon is down is recorded only in main's supervisor trace (a diagnostic, not an audit row): an intentional audit loss, **residual RR-110** (section 10). Automatic-restart audit coverage is therefore not complete. A daemon that starts afterwards has an empty table and no instance switch to record.

### 4.6 The attach audit row

`terminal.attach` carries `terminalId` and the ids only. **`conn` is removed from the payload AND from `TERMINALS_PAYLOAD_ALLOWLIST`**, each tested on its own: a capability does not go into the audit log. This retires DC-3a's attach row.

## 5. The pty process: retirement is monotonic

Main cannot close a port end once it is transferred, and how Chromium closes a navigated document's ports is not something to rely on. The daemon's control channel and main's `pty-data` reach the pty process on independent channels with no order between them, so a `drop-conn` can arrive before the hand-over it is meant to end. So:

- **`{ t: "drop-conn", conn }`**, a new control message. The service **retires the name**, whether it was served or not:
  - it adds it to `usedNames` (a tombstone kept for the process's life, spending the budget once), so a later `pty-data` for it is closed at once and answered `conn-refused` `retired`;
  - it clears every terminal's grant naming it, so a grant sent before the drop is gone;
  - it closes the data channel served under it, if any, which already clears that channel's owner and listeners (the merged `closeChannel`).

  A repeated drop is harmless and never restores a name. A `grant` naming a retired name with no live channel is refused (`foreign_terminal`). Only the control channel can send it; a data channel sending it is refused `unsupported`, as for any control message. When the budget is already full, an unserved name needs no tombstone: every new `pty-data` is refused anyway.
- **`{ t: "conn-served", conn }` and `{ t: "conn-refused", conn, code }`**, new control replies, one for every `pty-data` (section 2 step 5). A `conn-served` the daemon does not hold as `announced` is answered with `drop-conn`.
- **`{ t: "conn-closed", conn }`**, a new control reply: a served data channel closed on its own. The daemon ends the entry.
- **The one retire routine** in the daemon, used by `terminal.conn.drop`, `window.gone`, a newer epoch and the failure paths: remove the entry, give its counts back, send `drop-conn`. A test where the routine only deletes the row must fail.
- **On `window.gone`** (OS-3.2a sends it on destroyed, render-process-gone and a main-frame navigation, a reload included), the daemon, synchronously, in addition to OS-3.2a's session close:
  - advances the window's current epoch and retires every conn of the ended epoch and earlier;
  - runs DC-3c's `windowGone` abandonment of that window's pending opens.

  A live terminal stays running and is re-attached from another window with a new conn.
- **A data port never becomes a control port.** The pty entry's shape check is kept: one port, `pty-control` (with OS-3h's `generation`), or `pty-data` with exactly `conn`. Anything else is closed. A test pins that a `pty-data` port cannot spawn, grant, drop or kill.

### 5.1 A replaced pty control channel

OS-3h's latest-wins `serveControl` replaces the pty control channel; the service ends every terminal of the old channel (`own-shell-main-seam.md` section 3a).
- **For DC-3b:**
  - the terminals end (DC-3a's registry sees their exits through the port's dispose, review S1);
  - the data channels stay open and keep their names; an old grant cannot reach a new terminal;
  - a window re-attaches a NEW terminal with its existing conn, or asks for a new port.
- **A report lost with the old channel is reconciled.** On every control channel, a fresh service's first one included, the service first sends `{ t: "conns", live: [...] }`, the names of its open data channels (an empty list too). The daemon requires it as the channel's first report and fails closed when it is missing or malformed: it may have outlived an earlier pty process, so a skipped greeting must not look like a lost one. The daemon ends every `served` entry not in the list and sends `drop-conn` for every listed name it does not hold. `announced` entries stay: their hand-over may still arrive, and its report comes on the new channel. A restarted daemon holds nothing, so it retires every listed name.
- **Not in this note:** keeping terminals alive across a channel-only replacement.

## 6. The attestation (DC-3c's fifth part)

- **What it is:** main adds `broker: { dataBroker: true }` to the daemon's single `init` message. It is a top-level field next to `config`, never inside `HostConfig`, so no configuration file or environment value can carry it.
- **When main sends it:** only once its `axis:terminalPort` handler is installed and the pty process has adopted its acknowledged control channel (OS-3h).
- **Why it cannot be forged:** `init` arrives only on `process.parentPort`, which only the parent can write. Main is the only parent: it forks the daemon from the fixed bundle file. The pty process and every child the daemon starts have no handle on it. A plugin, a web client or a renderer can reach neither the parent port nor `init`, nor send `terminal.conn` or `terminal.conn.drop`.
- **The parser and the callback carry it.** Today's strict `init` is `{ type, config }` and `ControlClient` hands `onInit` only `config`. DC-3b adds the optional strict `broker` to the schema and passes it through `onInit` to `daemon-host/src/entry.ts`, which gives `composeDaemonHost` a `TerminalDataBroker`. Only then does the five-part predicate hold and `axis.terminals/1` is served.
- **A second `init`** stays counted and ignored, and can never upgrade the first: an unserved first `init` stays unserved.
- **An older main, or a test main without the broker,** omits the field, and the contract stays unserved.

## 7. With DC-3a and DC-3c

- **`attach`:** it still records the attaching window for revocation routing (DC-3c section 3). It now also requires a `served` conn bound to that window and its current epoch (section 4.2).
- **A registry revoke:** still revokes per terminal, permanently, in the pty process. A revoked terminal's viewer is told `exit` on its data channel, which stays open for that connection's other terminals.
- **`window.gone`:** now also retires the window's conns (section 5). Its DC-3c row in the lifecycle matrix gains that column.
- **The DC-3c residual "conn is caller-named until DC-3b" is closed.** The note and the contract say so in the same change as the code.
- **Unchanged:** the cap of 16 plain terminals, the 8 per workspace, and the both-subject admission.

## 8. What the code adds, in order

1. **First commit, the DC-3c code review 2 and 3 nits:**
   - the nested-revoke queue drains iteratively at the outermost dispatch, with a total bound, and the note's "nothing recurses" is corrected;
   - the cap test with 16 PENDING reservations;
   - the pty client's `dispose()` comment, and note 6.3's lines on a later direct kill and the non-Linux orphan, with the dispose test;
   - room in `compose.ts` (the wiring goes in `terminals/compose.ts`).
2. **The pty process** (OS-3h is merged; new service options go in `service-types.ts`): `drop-conn` with retirement, `conn-served`, `conn-refused`, `conn-closed`, `conns`.
3. **The daemon side:**
   - the `terminal.conn`, `terminal.conn.result`, `terminal.conn.ready` and `terminal.conn.drop` schemas beside OS-3h's control messages;
   - the conn table, the current-epoch watermark, the retire routine, the bounds, and the exhausted latch keyed by the confirmed `ptyInstance` (`pty-control-confirmed` gains the field);
   - the instance switch on both `pty-instance-ended` and the new confirmation, and pty reports read only from the current control channel;
   - the `terminals.restart` schema, its acknowledged accepted row and its allow-list entry;
   - the `attach` admission of section 4.2;
   - `window.gone` retiring conns;
   - the `init` `broker` field through the parser, `onInit` and the entry;
   - `conn` out of the attach audit row and the allow-list.
4. **Main's broker** (OS-3.2a is merged):
   - the `axis:terminalPort` handler body, replacing its `not_available` refusal: the bounds, the mint, the two waits with one settlement, the reply helper. The preload, its contract parser and the exact pin in `apps/desktop/test/preload-pin.test.mjs` are unchanged; a change to them would go in the same diff and be reviewed with OS-2's owner;
   - the `ptyInstance` numbering and its field in `pty-control-confirmed`, `pty-instance-ended` only on the old child's own `exit`, and no fork before it;
   - the native "Restart terminals" action with its dialog and the two `terminals.restart` messages;
   - the `init` field.

## 9. Must prove (each with a mutant)

Every denial fixture has a success baseline in the same setup, so a refusal cannot pass vacuously.

- **The binding:** `attach` refuses a conn of another window; of an older epoch of the same window; one never announced; one `announced` but not `served`; one after `terminal.conn.drop`, `window.gone`, a newer epoch or `conn-closed`; and an epoch-less identity. `terminal.conn` for an ended or older epoch, and for an existing or retired name, is refused without rebinding. Removing each check must let a grant through.
- **Late hand-over (B1):** with the real pty service and transferable ports, `grant`, then `drop-conn`, then the delayed `pty-data`, then a data `attach` and write: no output and no write after the drop. Also drop before grant. The test sends the control `grant` directly to the service: a daemon `attach` refused because its entry is only `announced` would never reach this schedule. A drop that treats an unknown name as a no-op must fail it.
- **Lost `window.gone` (S2):** keep the old daemon connection and the old data peer alive, omit `window.gone`, then deliver a signed newer-epoch connect: old output, write and resize stop, the old identity's attach is refused, and the 32/512 counts are reclaimed. Also with a newer `terminal.conn` before the connect. A retire that only deletes the row must fail.
- **On the real composed host:** `terminal.conn` entries and the data ports bound to `{ windowId, windowEpoch }` end at `window.gone`; a grant arriving after `window.gone` for its epoch is refused; an in-flight gated attach whose signal is aborted sends no grant.
- **The name budget (S1):** churn closed ports through a small injected budget: the next ask answers `exhausted`, its daemon charge is reclaimed, no renderer receives a port, and another window's asks follow the latch as section 4.3 says. A window past its 1024 quota is refused while another window is served, and a reload of it stays refused.
- **The latch's reset (round 2 M1, round 3 M1):** exhaust a small budget, replace the pty process while the daemon keeps running, observe the old child's `exit`, confirm the new instance, then broker and attach a fresh conn. A mutant that never clears the latch must fail it. A same-process control replacement (a new `generation`, the same `ptyInstance`) keeps the latch. A `terminal.conn` for the old instance, or before the switch, is refused, and an ask pending across the replacement settles refused and posts nothing.
- **The old process still alive:** a delayed or failed old teardown (a kill that fails, an `exit` withheld) while the new child acknowledges normally: no switch, the latch stays, the old counts are not given back, the old data peer's entry stays charged, and no fresh conn is brokered; after the old `exit` arrives, fresh brokering succeeds. Past the 5 s bound, main forks nothing and reports `teardown_failed`. A mutant that treats a kill sent or a settled shutdown as the old process's death must fail. A late old `conn-closed` or `conn-refused exhausted` after the switch changes neither the new counts nor the latch.
- **The restart audit:** accepted, cancelled, `restarted`, `teardown_failed` and `start_failed` each write their row with actor `user` and the closed payload, through the real `AuditLog` and its allow-list; no stop happens before the accepted row is acknowledged; without the acknowledgement nothing restarts. Removing the accepted-row emission must fail the test even though the supervisor still logs and the terminals still exit.
- **An unrequested restart:** a crash restart and a restart after OS-3h's teardown each write one `pty.restarted` row with actor `daemon`, its `cause`, its `outcome` and the closed payload, through the real `AuditLog` and its allow-list, with no `confirm` row and no acknowledgement wait: `restarted`; `teardown_failed` when the old `exit` never comes; `start_failed` with no `newInstance` when the replacement's fork throws, and `start_failed` when it was forked but never adopted. Removing the emission must fail the test, and the fork-failure and failed-adoption outcomes each have their own mutant.
- **A restart with the daemon down:** a user restart without the daemon's acknowledgement restarts nothing and tells the user; main writes no audit row itself (a test pins that main has no audit writer). A crash restart while the daemon is down leaves a supervisor trace only, and the next daemon starts with an empty table and writes no switch row.
- **Bounds:** the 33rd conn in one window; the 513th in a 17th, non-full window after 16 full ones; drop one and replace it; pending entries counted; no underflow. Main's 5th pending ask in one window, and the 65th in total arriving from a 17th window, are refused before any announcement. The global cases use a window under its own cap, so a per-window check cannot mask a global-cap mutant.
- **Ownership:** A and B attach one terminal in both orders, a CLI run's terminal included: the last grant owns it, the earlier viewer cannot read, write or resize, and dropping the earlier conn leaves the new viewer working. A grant naming a retired name (dropped, closed, or unseen at a full budget) changes nothing: the live viewer keeps the terminal. So the daemon never treats a grant to B as ending A's access: A ends only by an explicit `drop-conn`, a `revoke` or `window.gone`.
- **Main's broker, Electron-free over MessageChannel fakes:**
  - the sender check runs before the payload is parsed;
  - conns are unique and from the crypto source;
  - nothing is posted to the pty process before `result`, nothing to the renderer before `ready`;
  - exactly one port to the pty process and one to the renderer, with only the conn string beside it;
  - the timer just before `result` or `ready`, and `ready` queued after the timer or a drop: exactly one closed answer, and no channel or binding recreated; `ready` before the timer is not undone;
  - the reply helper refusing at post time (the document changed during the wait): the kept end closed and the conn dropped;
  - navigation, reload or crash before `result`, between the acknowledgements, and while viewing; the renderer retaining or transferring its peer: no port to the ended document and no retained channel usable after retirement;
  - the pty post or the renderer post throwing, and the control channel closing during the wait: every held end closed, counts reclaimed.
- **The control messages:** `terminal.conn` and `terminal.conn.drop` sent through a renderer connection or a data port grant nothing; bad or extra keys, a bad epoch or `requestId` are refused with no conn in the answer.
- **Reconciliation:** a `conn-closed` lost with a replaced control channel is recovered by `conns`; a restarted daemon retires every listed name; a control channel whose first report is not a valid `conns` fails closed.
- **The viewer state on a CLI run:** the `axis.cli-runs/1` row gains an optional, closed `viewerState: "attached" | "detached"`, set by the daemon when a revoke reaches the run's terminal viewer (terminal-trust-revocation.md section 5). A revoke flips it; the row never carries a terminal id, a conn or a path; an old reader still parses the row.
- **The attestation,** through the real entry with the four port parts and the routing installed. First the positive case: a valid first `init` with a top-level `broker`, through the real parser, `onInit`, the entry and the composition, advertises `axis.terminals/1` and installs its handlers and policy rows. Dropping the field at the parser, at `onInit` or at the entry must fail it. Then, each on its own: an `init` without `broker` is not served; a `broker` inside `config` is not honoured; a second `init` with a broker cannot upgrade an unserved first.
- **A data port is not a control port:** a `pty-data` channel cannot spawn, grant, drop or kill.
- **Audit and the capability string:** the `terminal.attach` row through the host's merged allow-list carries no `conn`, with the emission and the allow-list rule each removed alone; no log line, audit row or error, after failures as well as successes, contains a minted conn.

## 10. Residual

| ID | Residual | Risk | Owner | Ticket | Gate | Status |
|---|---|---|---|---|---|---|
| RR-110 | A pty crash restart (or a restart after OS-3h's teardown) while the daemon is down or degraded writes no audit row: the daemon is the only audit writer and main never writes the log, so it is recorded only in main's supervisor trace. Automatic-restart audit coverage is not complete. | Low | main / daemon-host | DC-3b | 1a/L7 (DMN-5) | Open pending owner acceptance |

The register row ships with the implementation PR.
