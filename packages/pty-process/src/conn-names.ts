// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-3b (terminal-data-broker.md section 5): the pty process's data connection names. Each name is spent once for the life of the
// service, whether it is first SERVED (a `pty-data` port arrived under it) or first RETIRED (a `drop-conn` arrived before its port:
// the daemon's control channel and main's hand-over reach this process on independent channels, with no order between them).
// Retirement is monotonic: a retired name is never served and never granted, and no later message restores it.
//
// Bounded by the lifetime budget (`maxConnNames`), and nothing is ever evicted: forgetting a name would let a late grant be claimed
// by a later port. When the budget is full, an unseen name needs no tombstone: any port under it is refused `exhausted` anyway.

export type ConnClaim = "served" | "reused" | "retired" | "exhausted";

export interface ConnNames {
  /** A `pty-data` port under `conn`: `served` spends the name; anything else is the refusal to report. */
  claim(conn: string): ConnClaim;
  /** `drop-conn`: the name may never be served or granted again, whether or not its port has arrived. */
  retire(conn: string): void;
  /** True when no port can ever be served under `conn` from now on and it has no live one: a grant naming it is void. */
  retired(conn: string): boolean;
  readonly size: number;
  clear(): void;
}

export function createConnNames(max: number): ConnNames {
  const names = new Map<string, "served" | "retired">();
  return {
    claim(conn) {
      const s = names.get(conn);
      if (s === "retired") return "retired";
      if (s === "served") return "reused";
      if (names.size >= max) return "exhausted";
      names.set(conn, "served");
      return "served";
    },
    retire(conn) {
      if (names.has(conn) || names.size < max) names.set(conn, "retired");
    },
    retired: (conn) => names.get(conn) === "retired" || (!names.has(conn) && names.size >= max),
    get size() {
      return names.size;
    },
    clear: () => names.clear(),
  };
}
