// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The typed module rule's React elements (module-typed-react.mjs) and realm first line (module-typed-realm.mjs), case by
// case: each allowed form, and the nearest refused one. Each fixture is its own file in the files module's src/ and
// type-checks.

const H = 'import type { ModuleContext } from "@axis/shell-sdk";\n';
const V = 'import { View } from "./el-view.js";\n';

/** The component the element fixtures render, and one that takes children. */
export const SUPPORT = {
  "el-view.tsx": `${H}export function View({ ctx }: { readonly ctx: ModuleContext }) {\n  ctx.router.open("tree");\n  return null;\n}\n`,
  "el-box.tsx": 'import type { ReactNode } from "react";\nexport function Box({ children }: { readonly children?: ReactNode }) {\n  return <div>{children}</div>;\n}\n',
};

/** A carrying element in each allowed place: no violation. */
export const ELEMENTS_OK = {
  "el-component.tsx": `${H}${V}export function Panel({ ctx, show }: { readonly ctx: ModuleContext; readonly show: boolean }) {\n  return (\n    <div>\n      {show ? <View ctx={ctx} /> : null}\n      {show && <View ctx={ctx} />}\n      <>\n        <View ctx={ctx} />\n      </>\n    </div>\n  );\n}\nexport const Arrow = ({ ctx }: { readonly ctx: ModuleContext }) => <View ctx={ctx} />;\nexport const Use = ({ ctx }: { readonly ctx: ModuleContext }) => <Panel ctx={ctx} show={true} />;\n`,
  "el-route.tsx": `${H}${V}export function activate(ctx: ModuleContext): void {\n  ctx.bind.route("a", () => <View ctx={ctx} />);\n  ctx.bind.route("b", () => {\n    return <View ctx={ctx} />;\n  });\n}\n`,
  "el-own-names.tsx": "function isValidElement(x: number) {\n  return x > 0;\n}\nconst Children = { count: (x: number) => x };\nexport function f() {\n  return [isValidElement(1), Children.count(2)];\n}\n",
  "el-plain.tsx": 'export function Plain({ n }: { readonly n: number }) {\n  const el = <p>{n}</p>;\n  return [1, 2].map((i) => <span key={i}>{el}</span>);\n}\n',
};

/** The nearest refused forms. */
export const ELEMENTS_NEAR = {
  "el-readback.tsx": `${H}${V}export function f(ctx: ModuleContext) {\n  const el = <View ctx={ctx} />;\n  return el.props;\n}\n`,
  "el-own-parent.tsx": `${H}${V}import { Box } from "./el-box.js";\nexport function Wrap({ ctx }: { readonly ctx: ModuleContext }) {\n  return (\n    <Box>\n      <View ctx={ctx} />\n    </Box>\n  );\n}\n`,
  "el-called.tsx": `${H}${V}function Panel({ ctx }: { readonly ctx: ModuleContext }) {\n  return <View ctx={ctx} />;\n}\nexport const f = (ctx: ModuleContext) => Panel({ ctx });\n`,
  "el-map.tsx": `${H}${V}export function List({ ctx }: { readonly ctx: ModuleContext }) {\n  return <div>{[1, 2].map((i) => <View key={i} ctx={ctx} />)}</div>;\n}\n`,
  "el-array.tsx": `${H}${V}export function Two({ ctx }: { readonly ctx: ModuleContext }) {\n  return [<View key="a" ctx={ctx} />];\n}\n`,
  "el-spread.tsx": `${H}${V}export function Two({ ctx }: { readonly ctx: ModuleContext }) {\n  return [<View key="a" {...{ ctx }} />];\n}\n`,
  "el-child.tsx": `${H}${V}export function Two({ ctx, show }: { readonly ctx: ModuleContext; readonly show: boolean }) {\n  return [\n    <div key="a">\n      <View ctx={ctx} />\n    </div>,\n    <div key="b">{show && <View ctx={ctx} />}</div>,\n  ];\n}\n`,
  "el-portal.tsx": 'import type { ReactPortal } from "react";\nexport function f(p: ReactPortal) {\n  return p.key;\n}\n',
  "el-dom-element.tsx": "export function f(e: Element) {\n  return e.tagName;\n}\n",
  "el-apis.tsx": 'import { Children, cloneElement, isValidElement, type ReactNode } from "react";\nexport function Peek({ children }: { readonly children?: ReactNode }) {\n  return isValidElement(children) ? cloneElement(children) : Children.count(children);\n}\n',
  "el-destructure.tsx": "export function f() {\n  const { props } = <p>x</p>;\n  return props === undefined;\n}\n",
};

/** Writes and reads on what the module owns, ordinary uses of shared values, DOM reads and data writes: no violation. */
export const REALM_OK = {
  "rm-own.ts": "class K {\n  x = 0;\n  set() {\n    this.x = 1;\n    this.x += 1;\n  }\n}\nexport function f(o: { a: number }, r: Record<string, number>) {\n  const local: { a: number } = { a: 1 };\n  local.a = 2;\n  o.a++;\n  r[\"k\"] = 1;\n  delete r[\"k\"];\n  const arr: number[] = [];\n  arr[0] = 1;\n  const reg = { assign: (n: number) => n, getPrototypeOf: (n: number) => n };\n  const h: { cb: () => void } = { cb: () => undefined };\n  h.cb = () => undefined;\n  const Kind = K;\n  return [local, arr, new K(), reg.assign(1), reg.getPrototypeOf(2), new Kind()];\n}\n",
  "rm-library.ts": "export function f(x: unknown, xs: readonly (string | null)[]) {\n  const m = new Map<string, number>();\n  return [m, Promise.resolve(1), x instanceof Error, typeof Promise, xs.filter(Boolean), xs.map(String), Object.keys({}), JSON.stringify({}), Array.isArray(x), Object.assign({}, { a: 1 }), \"a\" in Math, x === JSON, String.raw`x`];\n}\nexport class Q extends Error {}\nexport const p: Promise<number> | undefined = undefined;\nexport const t: typeof JSON | undefined = undefined;\n",
  "rm-dom.tsx": 'import { useRef } from "react";\nexport function C({ n }: { readonly n: number }) {\n  const r = useRef<HTMLDivElement | null>(null);\n  const seen = useRef(0);\n  seen.current = n;\n  const title = String(n);\n  r.current?.focus();\n  return <div ref={r} onClick={() => r.current?.focus()}>{title}</div>;\n}\nexport function g(a: number[], o: { n: number }) {\n  a[0] = 1;\n  for (const v of a) a[0] = v;\n  [a[1], o.n] = [2, 3];\n  for (o.n of a) break;\n}\n',
};

/** Each write, alias or reflection on what the module does not own, and each write of a library method. */
export const REALM_NEAR = {
  "rm-proto-write.ts": "export function f() {\n  Promise.prototype.then = Promise.prototype.then;\n}\n",
  "rm-global-write.ts": 'export function f() {\n  JSON.stringify = () => "";\n}\n',
  "rm-helper-global.ts": 'export function f() {\n  (globalThis as unknown as Record<string, unknown>)["__rest"] = () => ({});\n}\n',
  "rm-computed.ts": "export function f(k: string) {\n  return (window as unknown as Record<string, unknown>)[k];\n}\n",
  "rm-define.ts": 'export function f() {\n  Object.defineProperty(Object.prototype, "then", { get: () => undefined });\n}\n',
  "rm-get-proto.ts": "export function f() {\n  return Object.getPrototypeOf(Promise.resolve());\n}\n",
  "rm-descriptor.ts": 'export function f() {\n  return Object.getOwnPropertyDescriptor(Promise, "resolve");\n}\n',
  "rm-assign.ts": 'export function f() {\n  Object.assign(JSON, { stringify: () => "" });\n}\n',
  "rm-constructor-value.ts": "function keep(x: unknown) {\n  return x;\n}\nexport function f() {\n  const P = Promise;\n  return [P, keep(Map),\n    keep(Boolean)];\n}\n",
  "rm-constructor-read.ts": "export function f() {\n  return (() => 0).constructor;\n}\n",
  "rm-proto-read.ts": 'export function f(o: object) {\n  return [(o as { __proto__?: object }).__proto__, (o as Record<string, unknown>)["__defineGetter__"]];\n}\n',
  "rm-delete.ts": "export function f() {\n  delete (globalThis as unknown as { x?: number }).x;\n}\n",
  "rm-increment.ts": "export function f() {\n  (window as unknown as { n: number }).n++;\n}\n",
  "rm-react-write.ts": 'import { useEffect } from "react";\nexport function f() {\n  (useEffect as unknown as { x: number }).x = 1;\n}\n',
  "rm-sdk-write.ts": 'import { DaemonError } from "@axis/shell-sdk";\nexport function f() {\n  (DaemonError as unknown as { x: number }).x = 1;\n}\n',
  "rm-sdk-class.ts": 'import { DaemonError } from "@axis/shell-sdk";\nfunction keep(x: unknown) {\n  return x;\n}\nexport function f(e: unknown) {\n  return [keep(DaemonError), e instanceof DaemonError, new DaemonError("E_NOT_FOUND")];\n}\n',
  "rm-alias.ts": 'export function f() {\n  const J = JSON;\n  J.stringify = () => "";\n  const { parse } = JSON;\n  return parse;\n}\n',
  "rm-own-return.ts": 'function g() {\n  return Math;\n}\nexport function f() {\n  g().random = () => 4;\n}\n',
  "rm-reflect-own.ts": 'export function f() {\n  const o = {};\n  Object.setPrototypeOf(o, null);\n  Object.assign(o, { a: 1 });\n  const d = Object.defineProperty;\n  return [d, Object.getPrototypeOf(o)];\n}\n',
  "rm-destructure-proto.ts": "export function f() {\n  const { prototype: p } = Map;\n  return p;\n}\n",
  "rm-global-name.ts": "export function f(h: () => void) {\n  onclick = h;\n}\n",
  "rm-dom-write.ts": 'export function f(e: Event, h: () => void, k: string) {\n  document.body.addEventListener = h as never;\n  const el = document.querySelector("p") as HTMLElement;\n  el.addEventListener = h as never;\n  el["onclick"] = h;\n  (e.target as HTMLElement).onclick = h;\n  (el as unknown as Record<string, unknown>)[k] = h;\n}\n',
  "rm-pattern.ts": "export function f(o: { a: () => void }, fs: (() => void)[], h: HTMLElement) {\n  ({ a: h.onclick } = o);\n  [h.onclick] = [o.a];\n  for (h.onclick of fs) break;\n  delete (h as { onclick?: unknown }).onclick;\n  [h.onclick = o.a] = [];\n}\n",
  "rm-dom-alias.ts": "export function f() {\n  const b = document.body;\n  const a = document.activeElement;\n  const p = new Proxy(document, {});\n  const v = Object.values(globalThis);\n  return [b, a, p, v];\n}\n",
  "rm-port.ts": "export function f() {\n  return MessagePort.prototype.postMessage;\n}\n",
  "rm-window-member.ts": "function keep(x: unknown) {\n  return x;\n}\nexport function f() {\n  return keep(window.Promise);\n}\n",
};
