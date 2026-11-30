// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The pty.node hash the native conformance expects (OS-3p P5). Until linux-x64 is promoted it is this constant: the hash of the
// current build (since RR-120, the patched one), set by its own reviewed commit from the hash the build printed in CI.
// THE PROMOTION COMMIT DELETES IT: the
// manifest's linux-x64 entry is then the only source, and test/conformance.test.mjs fails while both exist (that test imports
// the constant by name, so the promotion commit edits it too).
export const FIRST_BUILD_SHA256 = "b4f8ef67cb0dd2299ef5552625c6fd1634384993f16e7c3d855b14a92182ddb8";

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
