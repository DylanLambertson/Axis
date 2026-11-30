// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The pty.node hash the native conformance expects (OS-3p P5). Until linux-x64 is promoted it is this constant: the hash of the
// current build (since RR-120, the patched one), set by its own reviewed commit from the hash the build printed in CI.
// THE PROMOTION COMMIT DELETES IT: the
// manifest's linux-x64 entry is then the only source, and test/conformance.test.mjs fails while both exist (that test imports
// the constant by name, so the promotion commit edits it too).
export const FIRST_BUILD_SHA256 = "e333c757f0ef06400e4658d0784b3aa4bb0e6a6d37f67d777761eb3f1cefcea6";

/** The expected hash: the promoted entry once there is one, else the first build's constant. */
export function expectedHash(manifest, first = FIRST_BUILD_SHA256) {
  const entry = manifest.native?.["linux-x64"];
  if (Array.isArray(entry)) return entry.length === 1 ? entry[0].sha256 : undefined;
  return entry === "unpromoted" ? first : undefined;
}

/** True when the manifest is promoted while the first build's constant is still in `source` (this file's text): stale. */
export function staleConstant(manifest, source) {
  return Array.isArray(manifest.native?.["linux-x64"]) && source.includes("FIRST_BUILD_SHA256");
}
