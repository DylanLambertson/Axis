// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The pty entry's terminal spawn (OS-3p P4): today's refusal while the native terminal is off (every build until P6, which needs
// the owner's acceptance of RR-111 and a second review), else node-pty through the verifying loader, loaded at the first spawn.
import { createNodePtySpawn, type NodePtySpawn, type SpawnFn } from "@axis/pty-process";

/** Exactly the refusal the entry had before the loader existed: the service answers it as a failed spawn (fail closed). */
export const refusedSpawn = (() => {
  throw new Error("no terminal backend");
}) as SpawnFn;

/** Off: the refusal, and `makeLoader` is never called. On: one loader, asked at each spawn (it caches its own outcome). */
export function terminalSpawn(enabled: boolean, makeLoader: () => { load(): NodePtySpawn }, platform: string = process.platform): SpawnFn {
  if (!enabled) return refusedSpawn;
  const loader = makeLoader();
  return createNodePtySpawn((file, args, options) => loader.load()(file, args, options), platform);
}
