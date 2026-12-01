// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The typed module rule's smallest capability (module-typed-exact.mjs), case by case: the two exact types in each of the
// five places (allowed), and next to each place the nearest form that stays refused: a third type (a wider Pick, a local
// Pick, a union of the two, a generic, a library generic, a type the module declares), a closure that lets the holder out,
// a hook dependency that is not a name, a function handed to an intent or a command, a reassignable function. Each fixture
// is its own file in the files module's src/ and type-checks.

const H = 'import type { ModuleContext } from "@axis/shell-sdk";\n';
const R = '"axis.files/1", "list", {}';
const P = 'Pick<ModuleContext, "daemon">';
const VIEW = `${H}export function View({ ctx }: { readonly ctx: ModuleContext }) {\n  ctx.router.open("tree");\n  return null;\n}\n`;

/** The component the JSX and createElement fixtures name, and a library (outside React) that declares a useEffect. */
export const SUPPORT = { "e-view.tsx": VIEW };
export const OTHER_LIB = { "<repo>/node_modules/csstype/hooks.d.ts": "export declare function useEffect(run: () => void, deps: readonly unknown[]): void;\n" };

/** Each allowed form once: no violation. */
export const EXACT = {
  "e-param.ts": `${H}export function f(ctx: ModuleContext) {\n  return ctx.daemon.request(${R});\n}\n`,
  "e-pick.ts": `${H}export function f(ctx: ${P}) {\n  return ctx.daemon.request(${R});\n}\n`,
  "e-optional.ts": `${H}export function f(ctx?: ModuleContext) {\n  return ctx === undefined ? undefined : ctx.daemon.request(${R});\n}\n`,
  "e-own-call.ts": `${H}function g(c: ${P}) {\n  return c.daemon.request(${R});\n}\nexport function f(ctx: ModuleContext) {\n  return g(ctx);\n}\n`,
  "e-const-fn.ts": `${H}const g = (c: ${P}) => c.daemon.request(${R});\nexport const f = (ctx: ModuleContext) => g(ctx);\n`,
  "e-new.ts": `${H}class Load {\n  readonly done: Promise<unknown>;\n  constructor(c: ${P}) {\n    this.done = c.daemon.request(${R});\n  }\n}\nexport const f = (ctx: ModuleContext) => new Load(ctx).done;\n`,
  "e-jsx.tsx": `${H}import { View } from "./e-view.js";\nexport const f = (ctx: ModuleContext) => <View ctx={ctx} />;\n`,
  "e-route.ts": `${H}import { createElement } from "react";\nimport { View } from "./e-view.js";\nexport function activate(ctx: ModuleContext): void {\n  ctx.bind.route("a", () => (createElement(View, { ctx })));\n  ctx.bind.route("c", () => {\n    return createElement(View, { ctx });\n  });\n  ctx.bind.section("b", ({ id }: { readonly id?: string }) => (id === undefined ? null : createElement(View, { ctx })));\n}\n`,
  "e-sdk-call.ts": `${H}export function f(ctx: ModuleContext) {\n  ctx.router.open("tree");\n  ctx.disposables.add(ctx.events.subscribe("t", () => undefined));\n  return ctx.settings.get("x");\n}\n`,
  "e-deps.ts": `${H}import { useCallback, useEffect, useMemo } from "react";\nexport function useIt(ctx: ModuleContext) {\n  useEffect(() => undefined, [ctx]);\n  const a = useMemo(() => 1, [ctx]);\n  return useCallback(() => a, [ctx, a]);\n}\n`,
  "e-inspect.ts": `${H}export function f(ctx: ModuleContext | undefined, o: object) {\n  return [ctx === o, ctx !== undefined, ctx == null, ctx != o, !ctx, typeof ctx];\n}\n`,
  "e-array-param.ts": `export const f = ([a]: readonly [number]) => a;\n`,
  "e-closure.ts": `${H}export function f(ctx: ModuleContext) {\n  setTimeout(() => void ctx.daemon.request(${R}), 0);\n  [1, 2].forEach(() => ctx.router.open("tree"));\n  void Promise.resolve().then(() => void ctx.daemon.request(${R}));\n}\n`,
};

/** The nearest refused form next to each allowed one. */
export const NEAR = {
  "n-pick-two.ts": `${H}export function f(ctx: Pick<ModuleContext, "daemon" | "bind">) {\n  return ctx.daemon.request(${R});\n}\n`,
  "n-pick-generic.ts": `${H}export function f<K extends "daemon">(ctx: Pick<ModuleContext, K>) {\n  return ctx;\n}\n`,
  "n-local-pick.ts": `${H}type Pick<T, K extends keyof T> = { [P in K]: T[P] };\nexport function f(ctx: Pick<ModuleContext, "daemon">) {\n  return ctx.daemon.request(${R});\n}\n`,
  "n-alias.ts": `${H}type C = ModuleContext;\nexport function f(ctx: C) {\n  return ctx.daemon.request(${R});\n}\n`,
  "n-pick-bind.ts": `${H}export function f(b: Pick<ModuleContext, "bind">, r: ModuleContext["router"]) {\n  r.open("tree");\n  return b;\n}\n`,
  "n-pick-alias.ts": `${H}type D = ${P};\nexport function f(ctx: D) {\n  return ctx.daemon.request(${R});\n}\n`,
  "n-union-both.ts": `${H}export function f(ctx: ModuleContext | ${P}) {\n  return ctx.daemon.request(${R});\n}\n`,
  "n-narrow.ts": `${H}function g(c: ModuleContext) {\n  return c.daemon.request(${R});\n}\nexport function f(x: ModuleContext | string) {\n  return typeof x === "string" ? x : g(x);\n}\n`,
  "n-readonly.ts": `${H}export function f(ctx: Readonly<ModuleContext>) {\n  return ctx.daemon.request(${R});\n}\n`,
  "n-intersection.ts": `${H}export function f(ctx: ModuleContext & { readonly tag?: 1 }) {\n  return ctx.daemon.request(${R});\n}\n`,
  "n-type-param.ts": `${H}export function f<T extends ${P}>(ctx: T) {\n  return ctx.daemon.request(${R});\n}\n`,
  "n-lib-generic.ts": `${H}export function f(p: Promise<ModuleContext>, a: ReadonlyArray<${P}>) {\n  const m = new Map<string, number>();\n  return [p, a, m];\n}\n`,
  "n-lib-generic-var.ts": `${H}export function f() {\n  const m = new Map<string, ModuleContext>();\n  const w: WeakRef<${P}>[] = [];\n  return [m.size, w.length];\n}\n`,
  "n-structural.ts": `${H}export function f(o: { readonly daemon: ModuleContext["daemon"] }) {\n  return o.daemon.request(${R});\n}\n`,
  "n-interface.ts": `${H}export interface Has {\n  readonly c: ModuleContext;\n}\nexport type Also = { readonly d: ${P} };\n`,
  "n-own-daemon-like.ts": `export interface Mine {\n  request(c: string, m: string): void;\n}\n`,
  "n-closure-assign.ts": `${H}export function f(ctx: ModuleContext) {\n  let keep: unknown;\n  setTimeout(() => {\n    keep = ctx;\n  }, 0);\n  return () => keep;\n}\n`,
  "n-closure-arg.ts": `${H}function sink(x: unknown) {\n  return x;\n}\nexport function f(ctx: ModuleContext) {\n  [1].forEach(() => sink(ctx));\n}\n`,
  "n-closure-return.ts": `${H}export function f(ctx: ModuleContext) {\n  setTimeout(() => ctx, 0);\n}\n`,
  "n-closure-push.ts": `${H}export function f(ctx: ModuleContext, out: unknown[]) {\n  [1].forEach(() => out.push(ctx));\n}\n`,
  "n-this-deps.ts": `${H}import { useEffect } from "react";\nexport class K {\n  constructor(private readonly ctx: ModuleContext) {}\n  use() {\n    useEffect(() => undefined, [this.ctx]);\n  }\n}\n`,
  "n-deps-member.ts": `${H}import { useEffect } from "react";\nexport function useIt(o: { readonly ctx: ModuleContext }) {\n  useEffect(() => undefined, [o.ctx]);\n}\n`,
  "n-intent.tsx": `${H}import { createElement } from "react";\nimport { View } from "./e-view.js";\nexport const f = (ctx: ModuleContext) => ctx.intents.dispatch("openFile", () => createElement(View, { ctx }));\n`,
  "n-command.tsx": `${H}import { createElement } from "react";\nimport { View } from "./e-view.js";\nexport const f = (ctx: ModuleContext) => ctx.bind.command("c", () => void createElement(View, { ctx }));\n`,
  "n-route-other.tsx": `${H}import { createElement } from "react";\nimport { View } from "./e-view.js";\nexport function f(ctx: ModuleContext) {\n  const el = createElement(View, { ctx });\n  ctx.bind.route("a", () => el);\n}\n`,
  "n-let-fn.ts": `${H}let g = (c: ModuleContext) => c.daemon.request(${R});\nexport const f = (ctx: ModuleContext) => g(ctx);\nexport const swap = () => {\n  g = () => Promise.resolve(1);\n};\n`,
  "n-fn-value.ts": `${H}function g(c: ModuleContext) {\n  return c.daemon.request(${R});\n}\nexport const f = () => [g];\n`,
  "n-member-value.ts": `${H}export const f = (ctx: ModuleContext) => ctx.router;\n`,
  "n-omit.ts": `${H}export const f = (c: Omit<ModuleContext, "daemon">) => c;\n`,
  "n-pick-other.ts": `${H}export function f(o: Pick<{ readonly daemon: ModuleContext["daemon"]; readonly x: 1 }, "daemon">) {\n  return o.daemon.request(${R});\n}\n`,
  "n-lib-method.ts": `${H}export const f = (ctx: ModuleContext) => ctx.router.toString();\n`,
  "n-var-contract.ts": `${H}export const f = (ctx: ModuleContext, c: string) => ctx.daemon.request(c, "list", {});\n`,
  "n-var-method.ts": `${H}export const f = (ctx: ModuleContext, m: string) => ctx.daemon.request("axis.files/1", m, {});\n`,
  "n-react-other.ts": `import { useCallback } from "react";\nimport { View } from "./e-view.js";\nexport const useIt = () => useCallback(View, []);\n`,
  "n-own-create.ts": `${H}import { View } from "./e-view.js";\nfunction createElement(c: unknown, p: object) {\n  return [c, p];\n}\nexport const f = (ctx: ModuleContext) => createElement(View, { ctx });\n`,
  "n-create-lib.ts": `${H}import { createContext, createElement } from "react";\nexport const f = (ctx: ModuleContext) => createElement(createContext<ModuleContext | undefined>(undefined).Provider, { value: ctx });\n`,
  "n-command-return.tsx": `${H}import { createElement } from "react";\nimport { View } from "./e-view.js";\nexport const f = (ctx: ModuleContext) => ctx.bind.command("c", () => createElement(View, { ctx }));\n`,
  "n-own-route.tsx": `${H}import { createElement } from "react";\nimport { View } from "./e-view.js";\nconst own = { bind: { route: (_id: string, c: () => unknown) => c } };\nexport const f = (ctx: ModuleContext) => own.bind.route("r", () => createElement(View, { ctx }));\n`,
  "n-array-param.ts": `${H}export const f = ([c]: readonly [ModuleContext]) => c.daemon.request(${R});\n`,
  "n-overload-props.ts": `${H}function g({ ctx }: { readonly ctx: ModuleContext }): void;\nfunction g({ ctx }: { readonly ctx: ModuleContext }) {\n  void ctx.daemon.request(${R});\n}\nexport const f = (ctx: ModuleContext) => g({ ctx });\n`,
  "n-nested-props.ts": `${H}export function f({ ctx: { daemon } }: { readonly ctx: ModuleContext }) {\n  return daemon.request(${R});\n}\n`,
  "n-route-condition.tsx": `${H}import { createElement } from "react";\nimport { View } from "./e-view.js";\nexport const f = (ctx: ModuleContext) => ctx.bind.route("a", () => (createElement(View, { ctx }) ? 1 : 2));\n`,
  "n-react-props.ts": `${H}import { useReducer } from "react";\nfunction R(s: { readonly ctx: ModuleContext }, _a: number) {\n  return s;\n}\nexport const useIt = (ctx: ModuleContext) => useReducer(R, { ctx });\n`,
  "n-own-create-typed.ts": `${H}import { View } from "./e-view.js";\nfunction createElement<P>(c: (p: P) => unknown, p: P): void {\n  void [c === undefined, p === undefined];\n}\nexport const f = (ctx: ModuleContext) => createElement(View, { ctx });\n`,
  "n-other-hooks.ts": `${H}import { useEffect } from "csstype/hooks.js";\nexport const useIt = (ctx: ModuleContext) => useEffect(() => undefined, [ctx]);\n`,
  "n-uncalled-member.ts": `${H}export function f(ctx: ModuleContext) {\n  const open = ctx.router.open;\n  return open;\n}\n`,
  "n-reference.ts": '/// <reference types="node" />\nexport const t = 1;\n',
};

/** The SDK's own context with a generic member (its type holds nothing until called): a call whose result holds the daemon is
 * refused, the member's other method stays allowed. */
export const SDK_HOLDER = {
  from: "readonly disposables: { add(d: Disposable): void };",
  to: "readonly disposables: { add(d: Disposable): void };\n  readonly self: { get<T>(): T; id(): string };",
  // The daemon with a second method: only `request` is the daemon call (a literal pair to another method is refused).
  daemonFrom: "readonly daemon: { request(",
  daemonTo: "readonly daemon: { other(contract: string, method: string): void; request(",
  // A function with a body outside the module's src (here the SDK's) is not the module's own: a holder is not its argument.
  index: '\nimport type { ModuleContext as Held } from "./host.js";\nexport function keep(c: Held): string {\n  return typeof c;\n}\n',
  files: {
    "s-self.ts": `${H}export const f = (ctx: ModuleContext) => ctx.self.get<ModuleContext>().daemon.request(${R});\n`,
    "s-id.ts": `${H}export const f = (ctx: ModuleContext) => ctx.self.id();\n`,
    "s-other.ts": `${H}export const f = (ctx: ModuleContext) => ctx.daemon.other("axis.files/1", "list");\n`,
    "s-helper.ts": `${H}import { keep } from "@axis/shell-sdk";\nexport const f = (ctx: ModuleContext) => keep(ctx);\n`,
  },
};
