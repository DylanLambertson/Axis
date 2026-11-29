// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The Code OSS overlay's use of the shared daemon-call rule (scripts/lint/daemon-call-rule.mjs, moved there by OS-20) with the
// overlay's own allow-list and reconnect core. Kept until OS-22 retires the overlay.
import { scanDaemonCalls as scan } from "../../scripts/lint/daemon-call-rule.mjs";

/** The overlay's own allow-list: the own shell's (scripts/lint) has grown past it with OS-8's home reads. */
export const ALLOWED = Object.freeze(["axis.approvals pending", "axis.approvals resolve", "axis.audit status", "axis.cli-runs list", "axis.projects list", "axis.worktrees list", "axis.worktrees status"]);
export const CORE = "services/daemon/common/axisDaemonReconnect.ts";
/** The overlay's scan: `file` is relative to `vs/axis`. */
export const scanDaemonCalls = (file, text) => scan(file, text, CORE, { allowed: ALLOWED });
