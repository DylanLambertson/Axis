// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The typed module rule's page line (module-typed-page.mjs), case by case: the globals a module may name and the page's own
// types in type positions (allowed), and each page channel a module could reach (refused). Each fixture is its own file in
// the files module's src/ and type-checks.

/** The allowed globals, the page's types as types, and own values enumerated: no violation. */
export const PAGE_OK = {
  "pg-globals.ts": 'export async function f(xs: readonly string[]) {\n  const c = new AbortController();\n  const t = setTimeout(() => c.abort(), 10);\n  clearTimeout(t);\n  const at = performance.now() + Date.now() + Math.max(1, Number("2")) + parseInt("3", 10);\n  const m = new Map<string, number>([["a", 1]]);\n  await Promise.resolve(JSON.stringify(Array.from(m.keys())));\n  return [at, isNaN(at), new Set(xs), new Error("x"), /a/.test("a"), Object.keys({ a: 1 }), String(1), Boolean(0), NaN, Infinity];\n}\n',
  "pg-types.tsx": 'import type { MouseEvent as ReactMouseEvent } from "react";\nexport type W = Window | Document | MessagePort;\nexport function f(e: ReactMouseEvent<HTMLButtonElement>, o: { readonly a: number }) {\n  const copy = { ...o };\n  for (const k in copy) void k;\n  return [e.currentTarget.value, (e.target as HTMLElement).tagName, Object.values(copy), Object.entries(o)];\n}\ninterface History {\n  readonly n: number;\n}\nexport const h = (x: History) => x.n;\n',
};

/** Each page channel: a global outside the list, a page-typed value however reached, a DOM object enumerated or copied. */
export const PAGE_NEAR = {
  "pg-message.ts": "export const ports: MessagePort[] = [];\naddEventListener(\"message\", (e: MessageEvent) => {\n  ports.push(...e.ports);\n});\n",
  "pg-onmessage.ts": "export const ports: MessagePort[] = [];\nexport function f() {\n  onmessage = (e: MessageEvent) => {\n    ports.push(...e.ports);\n  };\n}\n",
  "pg-relatives.ts": "export const w = () => [top, parent, frames, opener, self];\n",
  "pg-storage.ts": 'export const f = () => [localStorage.getItem("k"), sessionStorage.length, indexedDB];\nexport const g = () => ({ sessionStorage });\n',
  "pg-keys.ts": 'export function f(h: (e: KeyboardEvent) => void) {\n  document.addEventListener("keydown", h, true);\n}\n',
  "pg-fetch.ts": 'export const f = () => [fetch("x"), new MessageChannel(), new BroadcastChannel("x"), structuredClone(1), queueMicrotask];\n',
  "pg-view.tsx": "import type { MouseEvent as ReactMouseEvent } from \"react\";\nexport function f(e: ReactMouseEvent<HTMLElement>) {\n  const v = e.view;\n  const d = e.currentTarget.ownerDocument;\n  const r = e.currentTarget.getRootNode() as Document;\n  return [v, d, r];\n}\n",
  "pg-cast.ts": "export function f(x: unknown) {\n  return (x as Window).name;\n}\n",
  "pg-enumerate.ts": "export function f(el: HTMLElement) {\n  const keys = Object.keys(el);\n  const values = Object.values(el);\n  const copy = { ...el };\n  for (const k in el) void k;\n  const merged = Object.assign({}, el);\n  return [keys, values, copy, merged];\n}\n",
  "pg-fiber.ts": 'export function f(el: HTMLElement, k: string) {\n  return (el as unknown as Record<string, unknown>)[k];\n}\n',
  "pg-proto-computed.ts": 'export function f(p: Promise<number>) {\n  const key = ["__pro", "to__"].join("");\n  return (p as unknown as Record<string, unknown>)[key];\n}\n',
  "pg-destructure-computed.ts": 'export function f(p: Promise<number>) {\n  const { ["__proto__"]: proto } = p as unknown as { readonly ["__proto__"]: { then: unknown } };\n  return proto;\n}\n',
  "pg-computed-name.ts": 'export function f(o: { readonly a: number }) {\n  const { ["a"]: a } = o;\n  return { ["b"]: a,\n    [1]: a };\n}\n',
  "pg-literal-proto.ts": "export function f(o: object) {\n  return { __proto__: o, a: 1 };\n}\n",
};
