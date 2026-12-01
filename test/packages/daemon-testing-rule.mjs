// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// `@axis/daemon/testing` marks an identity as attested (ticket PV-K1c review 1), so a shipped file that imported it could mint an
// identity the project trust gate accepts. Only tests and test support may import it: anything under a package's `src/` is
// refused. Used by imports.test.mjs; mirrors the RESTRICTED_MODULES row for daemon/testing.ts in scripts/code-oss/stage-scan.mjs.

export const DAEMON_TESTING = "@axis/daemon/testing";
/** `@axis/challenge/testing` reads a manager's challenge records (DC-4f, the generation proof): tests only, too. */
export const CHALLENGE_TESTING = "@axis/challenge/testing";
const WHY = new Map([
  [DAEMON_TESTING, "it marks identities as attested"],
  [CHALLENGE_TESTING, "it reads the approval manager's private records"],
]);

/** A refusal when shipped code (`inSrc`) imports a test-only subpath; otherwise null. */
export function daemonTestingVerdict(spec, inSrc) {
  for (const [sub, why] of WHY) {
    if (spec === sub || spec.startsWith(`${sub}/`)) return inSrc ? `only tests and test support may import ${sub} (${why})` : null;
  }
  return null;
}
