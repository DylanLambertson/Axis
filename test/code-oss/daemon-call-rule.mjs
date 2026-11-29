// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The Code OSS overlay's use of the shared daemon-call rule (scripts/lint/daemon-call-rule.mjs, moved there by OS-20): the same
// allow-list, with the overlay's reconnect core. Kept until OS-22 retires the overlay.
import { ALLOWED, scanDaemonCalls as scan } from "../../scripts/lint/daemon-call-rule.mjs";

export { ALLOWED };
export const CORE = "services/daemon/common/axisDaemonReconnect.ts";
/** The overlay's scan: `file` is relative to `vs/axis`. */
export const scanDaemonCalls = (file, text) => scan(file, text, CORE);
