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
  "el-plain.tsx": 'export function Plain({ n }: { readonly n: number }) {\n  const el = <p>{n}</p>;\n  return [1, 2].map((i) => <span key={i}>{el}</span>);\n}\n',
};

/** The nearest refused forms. */
export const ELEMENTS_NEAR = {
  "el-readback.tsx": `${H}${V}export function f(ctx: ModuleContext) {\n  const el = <View ctx={ctx} />;\n  return el.props;\n}\n`,
  "el-own-parent.tsx": `${H}${V}import { Box } from "./el-box.js";\nexport function Wrap({ ctx }: { readonly ctx: ModuleContext }) {\n  return (\n    <Box>\n      <View ctx={ctx} />\n    </Box>\n  );\n}\n`,
  "el-called.tsx": `${H}${V}function Panel({ ctx }: { readonly ctx: ModuleContext }) {\n  return <View ctx={ctx} />;\n}\nexport const f = (ctx: ModuleContext) => Panel({ ctx });\n`,
  "el-map.tsx": `${H}${V}export function List({ ctx }: { readonly ctx: ModuleContext }) {\n  return <div>{[1, 2].map((i) => <View key={i} ctx={ctx} />)}</div>;\n}\n`,
  "el-array.tsx": `${H}${V}export function Two({ ctx }: { readonly ctx: ModuleContext }) {\n  return [<View key="a" ctx={ctx} />];\n}\n`,
  "el-apis.tsx": 'import { Children, cloneElement, isValidElement, type ReactNode } from "react";\nexport function Peek({ children }: { readonly children?: ReactNode }) {\n  return isValidElement(children) ? cloneElement(children) : Children.count(children);\n}\n',
  "el-destructure.tsx": "export function f() {\n  const { props } = <p>x</p>;\n  return props === undefined;\n}\n",
};

/** Writes and reads on what the module owns, and ordinary uses of library constructors: no violation. */
export const REALM_OK = {
  "rm-own.ts": "class K {\n  x = 0;\n  set() {\n    this.x = 1;\n    this.x += 1;\n  }\n}\nexport function f(o: { a: number }, k: string, r: Record<string, number>) {\n  const local: { a: number } = { a: 1 };\n  local.a = 2;\n  o.a++;\n  r[k] = 1;\n  delete r[k];\n  const arr: number[] = [];\n  arr[0] = 1;\n  return [local, arr, new K()];\n}\n",
  "rm-library.ts": "export function f(x: unknown, xs: readonly (string | null)[]) {\n  const m = new Map<string, number>();\n  return [m, Promise.resolve(1), x instanceof Error, typeof Promise, xs.filter(Boolean), Object.keys({}), JSON.stringify({}), Array.isArray(x)];\n}\n",
};

/** Each write, alias or reflection on what the module does not own. */
export const REALM_NEAR = {
  "rm-proto-write.ts": "export function f() {\n  Promise.prototype.then = Promise.prototype.then;\n}\n",
  "rm-global-write.ts": 'export function f() {\n  JSON.stringify = () => "";\n}\n',
  "rm-helper-global.ts": 'export function f() {\n  (globalThis as unknown as Record<string, unknown>)["__rest"] = () => ({});\n}\n',
  "rm-computed.ts": "export function f(k: string) {\n  return (window as unknown as Record<string, unknown>)[k];\n}\n",
  "rm-define.ts": 'export function f() {\n  Object.defineProperty(Object.prototype, "then", { get: () => undefined });\n}\n',
  "rm-get-proto.ts": "export function f() {\n  return Object.getPrototypeOf(Promise.resolve());\n}\n",
  "rm-descriptor.ts": 'export function f() {\n  return Object.getOwnPropertyDescriptor(Promise, "resolve");\n}\n',
  "rm-assign.ts": 'export function f() {\n  Object.assign(JSON, { stringify: () => "" });\n}\n',
  "rm-constructor-value.ts": "function keep(x: unknown) {\n  return x;\n}\nexport function f() {\n  const P = Promise;\n  return [P, keep(Map)];\n}\n",
  "rm-constructor-read.ts": "export function f() {\n  return (() => 0).constructor;\n}\n",
  "rm-proto-read.ts": 'export function f(o: object) {\n  return [(o as { __proto__?: object }).__proto__, (o as Record<string, unknown>)["__defineGetter__"]];\n}\n',
  "rm-delete.ts": "export function f() {\n  delete (globalThis as unknown as { x?: number }).x;\n}\n",
  "rm-increment.ts": "export function f() {\n  (window as unknown as { n: number }).n++;\n}\n",
  "rm-react-write.ts": 'import { useEffect } from "react";\nexport function f() {\n  (useEffect as unknown as { x: number }).x = 1;\n}\n',
  "rm-sdk-write.ts": 'import { DaemonError } from "@axis/shell-sdk";\nexport function f() {\n  (DaemonError as unknown as { x: number }).x = 1;\n}\n',
  "rm-window-member.ts": "function keep(x: unknown) {\n  return x;\n}\nexport function f() {\n  return keep(window.Promise);\n}\n",
};
