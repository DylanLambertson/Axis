// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The discard journal's state machines (ticket DC-4c; docs/design/discard-hunks.md sections 5, 9.4 and 10.1), as DATA. The
// store checks every change against these tables, and the schema's triggers are generated from the same tables, so the
// two cannot disagree. A state or a transition is added here only with a decision: the test pins the whole matrix.

/** An operation: `open` until its final or settling transaction; then terminal. */
export const OPERATION_STATES = ["open", "done", "partial", "reconciled"] as const;
export type OperationState = (typeof OPERATION_STATES)[number];

/** A file of an operation (section 5). `reserved` only on a discard's file, while a restore of it is unresolved. */
export const FILE_STATES = ["pending", "replacing", "written", "possibly_written", "not_applied", "uncertain", "reserved", "restored", "restore_uncertain"] as const;
export type FileState = (typeof FILE_STATES)[number];

/** The release of an operation's backup (section 9.4): an intent, then the deletion, then the finalisation. */
export const RELEASE_STATES = ["none", "pending", "done"] as const;
export type ReleaseState = (typeof RELEASE_STATES)[number];

export const CONSISTENT_WITH = ["after", "before", "neither"] as const;
export type ConsistentWith = (typeof CONSISTENT_WITH)[number];

type Table<S extends string> = Readonly<Record<S, readonly S[]>>;

/**
 * The operation's transitions. `open` ends once: `done` (every file written), `partial` (the final transaction with any
 * file not written) or `reconciled` (settled by startup or live settlement). Terminal states never change.
 */
export const OPERATION_TRANSITIONS: Table<OperationState> = Object.freeze({
  open: Object.freeze(["done", "partial", "reconciled"] as const),
  done: Object.freeze([] as const),
  partial: Object.freeze([] as const),
  reconciled: Object.freeze([] as const),
});

/**
 * A file's transitions (section 5).
 * - `pending` becomes `replacing` (committed just before the rename) or `not_applied` (stopped, or still pending when settled).
 * - `replacing` becomes `written` (the rename returned and the read-back matched), `possibly_written` (a later step
 *   failed) or `uncertain` (still replacing when settled).
 * - A discard's file that holds a restorable version (`written`, `possibly_written`, `uncertain`) may be `reserved` by a
 *   restore's intent. `not_applied` holds nothing of the discard's, so there is nothing to restore.
 * - `reserved` ends as `restored` or `restore_uncertain` (the restore's final or settling transaction), or goes back to the
 *   state it was reserved from when the restore did not touch it (`RESERVED_RETURN`).
 * - `restored` is terminal: a second restore of the file refuses `already_restored`. `restore_uncertain` may be reserved
 *   again (section 10.2: restorable with `acceptUncertain`, which the service checks, as for `uncertain`).
 * - An `uncertain` or `restore_uncertain` file last observed as `neither` is never restorable (section 10.2): the schema
 *   refuses its reservation. A `restore_uncertain` file carries the restore's own observation, which may be absent (the
 *   restore possibly wrote it and was never settled), so `consistentWith` may be null for it.
 */
export const FILE_TRANSITIONS: Table<FileState> = Object.freeze({
  pending: Object.freeze(["replacing", "not_applied"] as const),
  replacing: Object.freeze(["written", "possibly_written", "uncertain"] as const),
  written: Object.freeze(["reserved"] as const),
  possibly_written: Object.freeze(["reserved"] as const),
  uncertain: Object.freeze(["reserved"] as const),
  not_applied: Object.freeze([] as const),
  reserved: Object.freeze(["restored", "restore_uncertain", "written", "possibly_written", "uncertain"] as const),
  restored: Object.freeze([] as const),
  restore_uncertain: Object.freeze(["reserved"] as const),
});

/** `reserved` goes back only to the state it was reserved from (the stored `reserved_from`). */
export const RESERVED_RETURN: readonly FileState[] = Object.freeze(["written", "possibly_written", "uncertain", "restore_uncertain"] as const);

/** The release: once, forward only. */
export const RELEASE_TRANSITIONS: Table<ReleaseState> = Object.freeze({
  none: Object.freeze(["pending"] as const),
  pending: Object.freeze(["done"] as const),
  done: Object.freeze([] as const),
});

/** A file state the operation's final or settling transaction may leave: everything but `pending` and `replacing`. */
export const FILE_SETTLED: readonly FileState[] = Object.freeze(FILE_STATES.filter((s) => s !== "pending" && s !== "replacing"));

export function allowed<S extends string>(table: Table<S>, from: S, to: S): boolean {
  return Object.prototype.hasOwnProperty.call(table, from) && (table[from] as readonly S[]).includes(to);
}

/** SQL for a trigger's WHEN: true when (OLD.col, NEW.col) is NOT an allowed change. Built from the table, never caller data. */
export function forbiddenChangeSql<S extends string>(table: Table<S>, col: string): string {
  const pairs = (Object.keys(table) as S[]).flatMap((from) => (table[from] as readonly S[]).map((to) => `(OLD.${col} = '${from}' AND NEW.${col} = '${to}')`));
  return `NEW.${col} IS NOT OLD.${col} AND NOT (${pairs.length === 0 ? "0" : pairs.join(" OR ")})`;
}

/** SQL list of a state set, for CHECK constraints. Built from the constants above only. */
export const sqlIn = (states: readonly string[]): string => `(${states.map((s) => `'${s}'`).join(", ")})`;
