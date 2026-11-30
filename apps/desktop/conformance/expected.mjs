// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The pty.node hash the native conformance expects (OS-3p P5): the manifest's promoted linux-x64 entry, the only source. The
// first build's constant that stood in for it before the promotion was deleted by the promotion commit, and no hash is written
// here (test/conformance.test.mjs keeps it that way). `first` is for the unit tests only: a fixture's hash against an
// unpromoted fixture manifest; an unpromoted manifest expects nothing without it, so the stage refuses.

/** The expected hash: the promoted entry when there is exactly one, else `first` for an unpromoted manifest, else nothing. */
export function expectedHash(manifest, first = undefined) {
  const entry = manifest.native?.["linux-x64"];
  if (Array.isArray(entry)) return entry.length === 1 ? entry[0].sha256 : undefined;
  return entry === "unpromoted" ? first : undefined;
}
