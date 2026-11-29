// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// A DOM-free reader of what a stateless view returns: it calls function components (the bodies use no hooks) and gives
// each host element as { tag, props, children }, a child being a node or a string. Tests read structure, not HTML.
import type { ReactElement, ReactNode } from "react";

export interface Node {
  readonly tag: string;
  readonly props: Readonly<Record<string, unknown>>;
  readonly children: readonly (Node | string)[];
}

export function render(node: ReactNode): (Node | string)[] {
  if (node === null || node === undefined || typeof node === "boolean") return [];
  if (typeof node === "string" || typeof node === "number" || typeof node === "bigint") return [String(node)];
  if (Array.isArray(node)) return node.flatMap((n) => render(n as ReactNode));
  const el = node as ReactElement<Record<string, unknown>>;
  const { children, ...props } = el.props;
  if (typeof el.type === "function") return render((el.type as (p: unknown) => ReactNode)(el.props));
  if (typeof el.type === "symbol") return render(children as ReactNode); // a fragment
  return [{ tag: el.type as string, props, children: render(children as ReactNode) }];
}

export function* walk(nodes: readonly (Node | string)[]): Generator<Node> {
  for (const n of nodes) {
    if (typeof n === "string") continue;
    yield n;
    yield* walk(n.children);
  }
}

/** All the text, in order. */
export const text = (nodes: readonly (Node | string)[]): string => nodes.map((n) => (typeof n === "string" ? n : text(n.children))).join("");
/** Every prop value of every element, as strings (a function prop as "function"). */
export const propValues = (nodes: readonly (Node | string)[]): string[] => [...walk(nodes)].flatMap((n) => Object.values(n.props).map((v) => (typeof v === "function" ? "function" : String(v))));
