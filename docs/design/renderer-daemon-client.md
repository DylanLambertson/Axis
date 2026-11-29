# The renderer's daemon client (PV-E0)

Status: built (ticket PV-E0, the X1b renderer replacement). Prerequisite of S3, S4, PV-D1, PV-V1, PV-V2 and PV-M5.

## What it is

Until PV-E0 the desktop renderer registered only `AxisUnavailableDaemonClient`, so every Axis view read local discovery and nothing came from the daemon. PV-E0 registers the real `IAxisDaemonClient` for the desktop build (`axis.desktop.main.ts`, after the shared entry); web and browser builds keep the unavailable client.

- **The only way to the daemon** is main's attested port: `connectAxisDaemon` asks `acquirePort('vscode:axisConnect', ...)`, main runs its sender checks and rate limit and hands the daemon a signed attestation (`main-answers.md` §2), then `hello`/`welcome`. The renderer holds no key, identity, attestation or path and stores nothing. Only `axisRendererDaemonClient.ts` imports `connectAxisDaemon`, and nothing else in the renderer calls `acquirePort` (pinned by `test/code-oss/renderer-daemon-client.test.mjs`).
- **No new capability:** the client asks for the contracts the shell already uses (`axis.projects`, `axis.worktrees`, `axis.cli-runs`, `axis.approvals`, version 1). The contracts are fixed; the method within them is a free string, but only workbench DI callers reach `request()` (today `axisDaemonApi.ts`, with fixed methods; no command forwards arguments and nothing is exported to a global), and the daemon's own policy decides every call.
- **Reconnect** (`services/daemon/common/axisDaemonReconnect.ts`, pure): `connecting`, then `ready` on `welcome`. When the port closes (a daemon restart, a new generation) it goes back to `connecting` and reconnects at once. A refused or timed-out connect (10 s, `AXIS_WELCOME_TIMEOUT_MS`) backs off from 250 ms, doubling to 30 s with ±20 % jitter. The status is `down` only after 5 failures in a row (`AXIS_DOWN_AFTER_FAILURES`) AND at least 15 s since the first of them (`AXIS_DOWN_AFTER_MS`, on the injected timers), so a normal supervisor restart shows "Connecting" and not "not connected"; it keeps retrying at the cap. A connection that closes within 10 s of its `welcome` (`AXIS_STABLE_AFTER_MS`) counts as a failed connect, so a daemon that accepts and closes at once backs off and turns `down` instead of looping; the count and the 15 s window reset only after the connection has stayed up that long. There is only ever one attempt in flight. A connect that answers after its bound is closed, not used.
- **Calls:** refused `unavailable` unless `ready`. Every pending call is rejected `unavailable` exactly once when the status leaves `ready`. A malformed reply (the protocol client's response check) is the closed `E_INTERNAL` and the connection stays up. Contract timeouts give `E_TIMEOUT`, and a cancelled token gives `E_CANCELLED` (the call is aborted on the port).
- **Not connected is said, never hidden:** local discovery remains only as the explicit "not connected" state. The dashboard notice reads "The Axis service is not connected. Worktrees are read from disk; agent runs, run trust and approvals are not shown." and the approvals region reads "Approvals need the Axis service. It is not connected, so none are shown." While `connecting` the approvals region reads "Approvals are not available yet: connecting to the Axis service." instead, matching the dashboard's "Connecting" notice. Run trust is never shown from discovery (S3's chips say "run trust unknown").
- **Out of scope:** the `axis.events/1` push transport (the protocol client ignores push frames; the shell keeps polling), and settings for the bounds.

## Follow-ups (review 1)

- **F1/F2, as built (PV-E0 F2):** main refuses a connect to a supervisor that has stopped for good with its closed reason (`stopped_lock_held`, `stopped_bad_config`, `stopped_degraded`, `stopped_crash_loop`). It chooses the reason only after the sender checks and the rate limit (`main-answers.md` §2).
  - The renderer reads the reason through a closed map (`stoppedReason`) and shows `failed{reason}` at once, so the existing "crashed repeatedly … Restart Axis", "degraded mode …", lock-held and bad-configuration notices are reached. It keeps retrying at the backoff, and a daemon that comes back is `ready` again. Any other refusal text stays a plain failed connect and is never shown.
  - After each `welcome`, and only then (never polled), the client reads `axis.audit/1.status` once, within what is left of the same 10 s welcome bound (one budget, no second timer). A present `degraded` object is status `degraded`; a read that fails or is slow is `ready`, because no state is invented from a missing answer. `degraded` comes from nothing else.
  - `axis.audit` joined the shell's contract list for that read only. `scripts/lint/daemon-call-rule.mjs` (moved from `test/code-oss/` by OS-20, which also runs it on the own shell's renderer in `test/packages/renderer-boundary.test.mjs`) parses every renderer-side file and allows the client's `request` only as a direct call with an allowed literal pair; aliases, bracket access, destructuring and computed arguments are refused, with a self-test of each evasion.
  - While `degraded`, reads still work, and the degraded and failed notices outrank a stale-data marker, because a degraded host does not serve the worktree reads. Approval cards show only from a ready service, so no Approve is ever offered that the host cannot act on. Run trust is not shown (the chips say "run trust unknown") and the banner offers no action: "The Axis service is read only (degraded): projects cannot be added or trusted."
- **N6 (handed to S3):** with the daemon connected, the dashboard's project header shows the daemon's run trust as "(Restricted Mode)", the Code OSS Workspace Trust term. S3's trust chips replace it.

## Evidence (development build on Xvfb, 2026-11-22)

The DOM was read over CDP: the notice, the approvals line and the project header. The main log is the dev build's.

| Step | Dashboard notice | Approvals line |
|---|---|---|
| Start (daemon degraded only for its audit anchor: no keychain under Xvfb) | "No repository is registered with the Axis service yet. ..." (only the daemon path produces it) | empty (usable) |
| SIGKILL of the daemon's own PID | "Connecting to the Axis service. Worktrees are read from disk meanwhile." | "Approvals need the Axis service. ..." (since review 1: "Approvals are not available yet: connecting ...") |
| The supervisor's restart (`restart_scheduled code=9`) | back to the daemon notice, without a reload | empty |
| Five more kills in a row (`failed reason=crash_loop`: no restart) | "The Axis service is not connected. ..." | "Approvals need the Axis service. ..." |

PV-E0 F2 (development build on Xvfb, 2026-11-22):

| Step | Dashboard notice | Banner and chips | Approvals line |
|---|---|---|---|
| Start without a secure storage backend (the host is degraded: `anchor_unreachable`) | "The Axis service is running in degraded mode. Reading works; starting runs and approving may be refused." | "The Axis service is read only (degraded): projects cannot be added or trusted."; no button; chip "? changes-repo: run trust unknown" | empty (reads work) |
| The same, with a project registered by an earlier run (review SF2: the worktree reads are not served) | the degraded notice, not "did not answer" | no button | "Approvals are not available: the Axis service is in degraded mode."; no cards and no enabled Approve |
| Six SIGKILLs of the daemon's own PID (`failed reason=crash_loop`; main logs `connect_refused reason=stopped_crash_loop`) | "The Axis service crashed repeatedly and was stopped. Restart Axis to try again. Worktrees are read from disk." | "Run trust unknown: the Axis service is not connected."; no button | "Approvals need the Axis service. …" |
| `lock_held`, `bad_config` | UNVERIFIED in the GUI (a second instance on the same data directory is not feasible on this rig); covered by `main-broker.test.ts` and the reconnect core's tests | | |

The screenshots (`01-connected`, `02`/`03-after-kill`, `04-reconnected`, `05-not-connected`) are kept with the reviewers' evidence, not in the repository.
