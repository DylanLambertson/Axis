// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// What a shipped file may take from `node:worker_threads` (DC-4b, docs/design/discard-hunks.md section 9.3). Every shipped
// file may take MessageChannel and MessagePort, as before. The ONE exception is the discard backup store, whose database
// must be owned off the event loop: its client file may take `Worker` and start exactly one worker from a fixed in-package
// module, and its worker file may take `parentPort`. Keyed by the staged path (`<package>/<path below src/>`), the same key
// SPAWN_FILES uses, so a test file, another file of the package or another package never matches. stage-ast.mjs enforces
// it on the parse, so in the import lint, the staging hook and the staged-tree check alike.

export const WORKER_BUILTIN = "node:worker_threads";
/** Names any shipped file may import from node:worker_threads. */
export const WORKER_SHARED_NAMES = new Set(["MessageChannel", "MessagePort"]);
/** The staged files that may take one more name, and that name. An allow-list: nothing else, in any file. */
export const WORKER_FILES = new Map([
  ["backup-store/client.ts", new Set(["Worker"])],
  ["backup-store/store-worker.ts", new Set(["parentPort"])],
]);
/** The file that starts the worker, and the one module it may start, exactly. */
export const WORKER_STARTER = "backup-store/client.ts";
/** The worker module, joined to the client's own directory (`join(import.meta.dirname, WORKER_MODULE)`). */
export const WORKER_MODULE = "store-worker.js";
/** The keys the worker's options object may have: limits and its own standard streams, environment, argv and name. */
export const WORKER_OPTION_KEYS = new Set(["resourceLimits", "env", "argv", "stdin", "stdout", "stderr", "name"]);
/** The built-ins any shipped file of the backup store may load: storage, files, paths, digests and the worker. */
export const BACKUP_STORE_BUILTINS = new Set(["node:sqlite", "node:fs", "node:fs/promises", "node:path", "node:crypto", WORKER_BUILTIN]);

/** node:sqlite: opened only without extension loading (a native library); these are the options a construction may set. */
export const SQLITE_BUILTIN = "node:sqlite";
export const SQLITE_OPTION_KEYS = new Set(["open", "readOnly", "enableForeignKeyConstraints", "enableDoubleQuotedStringLiterals", "timeout"]);
