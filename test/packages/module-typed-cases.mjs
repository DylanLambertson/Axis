// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The typed module rule's place cases (module-typed-exact.mjs): for each syntax kind a holder may not stand in, one
// module source where it does (the completeness test reads KIND_FIXTURES); the positions an open-world rule would allow; the
// binding patterns; escapes (throw, wider named functions, for-of targets, ambient declarations);
// the cast rule. Each fixture is its own file in the files module's src/ and type-checks unless its name says it does not.

const H = 'import type { ModuleContext } from "@axis/shell-sdk";\n';
const R = '"axis.files/1", "list", {}';

/** One refused fixture per syntax kind a holder cannot stand in (the violation names the kind, or a diagnostic refuses it). */
export const KIND_FIXTURES = {
  Decorator: `${H}const deco = (_v: unknown, _k: ClassDecoratorContext, c?: ModuleContext) => void c;\n@deco\nexport class X {}\n`,
  TaggedTemplateExpression: `${H}export const f = (ctx: ModuleContext) => {\n  const tag = (_s: TemplateStringsArray, c?: ModuleContext) => c;\n  return tag\`x\`;\n};\n`,
  TypeAssertionExpression: `${H}export const f = (ctx: ModuleContext) => <unknown>ctx;\n`,
  AsExpression: `${H}export const f = (ctx: ModuleContext) => ctx as unknown;\n`,
  SatisfiesExpression: `${H}export const f = (ctx: ModuleContext) => ctx satisfies unknown;\n`,
  NonNullExpression: `${H}export const f = (ctx: ModuleContext | undefined) => ctx!.bind;\n`,
  DeleteExpression: `${H}export function f(o: { c?: ModuleContext }) {\n  return delete o.c;\n}\n`,
  PostfixUnaryExpression: `${H}export function f(ctx: ModuleContext) {\n  let c = ctx;\n  c++;\n  return c;\n}\n`,
  TemplateSpan: `${H}export const f = (ctx: ModuleContext) => \`\${ctx}\`;\n`,
  YieldExpression: `${H}export function* f(ctx: ModuleContext) {\n  yield ctx;\n}\n`,
  SpreadElement: `${H}export const f = (ctx: ModuleContext) => [...[ctx]];\n`,
  SpreadAssignment: `${H}export const f = (ctx: ModuleContext) => ({ ...ctx });\n`,
  ExpressionWithTypeArguments: `${H}class A {\n  constructor(readonly c: ModuleContext) {}\n}\nexport class B extends A {}\n`,
  HeritageClause: `${H}class A {\n  constructor(readonly c: ModuleContext) {}\n}\nexport class B extends A {}\n`,
  ForInStatement: `${H}export function f(ctx: ModuleContext) {\n  const keys: string[] = [];\n  for (const k in ctx) keys.push(k);\n  return keys;\n}\n`,
  ForOfStatement: `${H}export function f(cs: readonly ModuleContext[]) {\n  for (const c of cs) void c.bind;\n}\n`,
  WithStatement: `${H}export function f(ctx: ModuleContext) {\n  with (ctx) {\n    return 1;\n  }\n}\n`,
  SwitchStatement: `${H}export function f(ctx: ModuleContext) {\n  switch (ctx) {\n    default:\n      return 1;\n  }\n}\n`,
  CaseClause: `${H}export function f(ctx: ModuleContext, x: object) {\n  switch (x) {\n    case ctx:\n      return 1;\n    default:\n      return 0;\n  }\n}\n`,
  ThrowStatement: `${H}export function f(ctx: ModuleContext) {\n  throw ctx;\n}\n`,
  ExportAssignment: `${H}const make = (c: ModuleContext) => c;\nexport default make;\n`,
  JsxSelfClosingElement: `${H}import * as v from "./kind-jsx-view.js";\nexport const f = (ctx: ModuleContext) => <v.View ctx={ctx} />;\n`,
  JsxOpeningElement: `${H}import * as v from "./kind-jsx-view.js";\nexport const f = (ctx: ModuleContext) => <v.View ctx={ctx}></v.View>;\n`,
  JsxClosingElement: `${H}import * as v from "./kind-jsx-view.js";\nexport const f = (ctx: ModuleContext) => <v.View ctx={ctx}></v.View>;\n`,
  JsxSpreadAttribute: `${H}import { View } from "./kind-jsx-view.js";\nexport const f = (ctx: ModuleContext) => {\n  const props = { ctx };\n  return <View {...props} />;\n};\n`,
  EnumMember: `${H}declare const ctx: ModuleContext;\nexport enum E {\n  A = ctx,\n}\n`,
  ComputedPropertyName: `${H}export const f = (ctx: ModuleContext) => ({ [ctx]: 1 });\n`,
  // The places the smallest capability no longer allows (each was a decided position before it).
  ConditionalExpression: `${H}export const f = (ctx: ModuleContext, b: boolean) => (b ? ctx : null) === null;\n`,
  AwaitExpression: `${H}export async function f(ctx: ModuleContext) {\n  return (await ctx) === undefined;\n}\n`,
  ElementAccessExpression: `${H}export const f = (ctx: ModuleContext) => ctx["bind"];\n`,
  VariableDeclaration: `${H}export function f(ctx: ModuleContext) {\n  const c = ctx;\n  return c === undefined;\n}\n`,
  Parameter: `${H}export function f(ctx: ModuleContext, c: ModuleContext = ctx) {\n  return c === ctx;\n}\n`,
  PropertyDeclaration: `${H}export const f = (ctx: ModuleContext) => class {\n  readonly c = ctx;\n};\n`,
  BindingElement: `${H}export function f(ctx: ModuleContext, o: { readonly x?: object }) {\n  const { x = ctx } = o;\n  return x;\n}\n`,
  ReturnStatement: `${H}export function f(ctx: ModuleContext) {\n  return ctx;\n}\n`,
  ArrowFunction: `${H}export function f(ctx: ModuleContext) {\n  return [1].map(() => ctx);\n}\n`,
  VoidExpression: `${H}export function f(ctx: ModuleContext) {\n  void ctx;\n}\n`,
  IfStatement: `${H}export function f(ctx: ModuleContext) {\n  if (ctx) return 1;\n  return 0;\n}\n`,
  WhileStatement: `${H}export function f(ctx: ModuleContext) {\n  while (ctx) break;\n}\n`,
  DoStatement: `${H}export function f(ctx: ModuleContext) {\n  do break;\n  while (ctx);\n}\n`,
  ForStatement: `${H}export function f(ctx: ModuleContext) {\n  for (; ctx; ) break;\n}\n`,
  ExpressionStatement: `${H}export function f(ctx: ModuleContext) {\n  ctx;\n}\n`,
};
/** The component the JSX kind fixtures name (a module component whose prop holds: allowed by itself). */
export const KIND_SUPPORT = {
  "kind-jsx-view.tsx": `${H}export function View({ ctx }: { readonly ctx: ModuleContext }) {\n  return <p>{ctx === undefined ? "" : "x"}</p>;\n}\n`,
};

/** The positions an open-world rule would allow, each once: refused but for the props forms and JSX (the files module's own). */
export const OPEN_WORLD = {
  "p-member-call.ts": `${H}export const f = (ctx: ModuleContext) => [ctx.bind, ctx.daemon.request(${R})];\n`,
  "p-element.ts": `${H}export function f(cs: readonly ModuleContext[]) {\n  return cs[0]?.daemon.request(${R});\n}\n`,
  "p-own-function.ts": `${H}function g<T extends ModuleContext>(c: T) {\n  return c.daemon.request(${R});\n}\nexport const f = (ctx: ModuleContext) => g(ctx);\n`,
  "p-own-class.ts": `${H}class C {\n  constructor(private readonly c: Pick<ModuleContext, "daemon">) {}\n  go() {\n    return this.c.daemon.request(${R});\n  }\n}\nexport const f = (ctx: ModuleContext) => new C(ctx).go();\n`,
  "p-jsx.tsx": `${H}import { View } from "./kind-jsx-view.js";\nexport const f = (ctx: ModuleContext) => <View ctx={ctx} />;\n`,
  "p-initial.ts": `${H}export function f(ctx: ModuleContext) {\n  const a = ctx;\n  let b: ModuleContext = a;\n  b = ctx;\n  b ??= ctx;\n  const list: ModuleContext[] = [];\n  list[0] = ctx;\n  return b.bind;\n}\nexport class Keep {\n  c: ModuleContext | undefined = undefined;\n  set(ctx: ModuleContext) {\n    this.c = ctx;\n  }\n}\n`,
  "p-literal.ts": `${H}export function f(ctx: ModuleContext) {\n  const o = { ctx, list: [ctx] };\n  return o.list[0]?.bind;\n}\n`,
  "p-return.ts": `${H}export function f(ctx: ModuleContext): ModuleContext {\n  return ctx;\n}\nexport const g = (ctx: ModuleContext) => ctx;\n`,
  "p-inspect.ts": `${H}export function f(ctx: ModuleContext | undefined, other: object) {\n  if (ctx) void 0;\n  while (!ctx) break;\n  do break;\n  while (ctx);\n  for (; ctx; ) break;\n  ctx;\n  return [ctx === other, typeof ctx, void ctx, "bind" in (ctx ?? {})];\n}\nexport const g = (ctx: ModuleContext) => (ctx ? 1 : 2);\n`,
  "p-transparent.ts": `${H}const noop = () => undefined;\nexport async function f(a: ModuleContext | undefined, b: ModuleContext, p: Promise<ModuleContext>) {\n  const c = (a ?? b);\n  const d = a ? a : b;\n  const e = await p;\n  const g = (noop(), b);\n  return [c.bind, d.bind, e.bind, g.bind];\n}\n`,
  // The shipped files module's three destructuring forms.
  "p-props.tsx": `${H}export function PickLike({ ctx }: { readonly ctx: ModuleContext }) {\n  return <p>{ctx.bind === undefined ? "" : "x"}</p>;\n}\n`,
  "p-props-two.tsx": `${H}export function TreeLike({ ctx, workspaceId }: { readonly ctx: ModuleContext; readonly workspaceId: string }) {\n  return <p>{ctx.bind === undefined ? workspaceId : "x"}</p>;\n}\n`,
  "p-use-state.tsx": `${H}import { useState } from "react";\nclass T {\n  constructor(readonly c: Pick<ModuleContext, "daemon">) {}\n}\nexport function useT(ctx: ModuleContext) {\n  const [t, setT] = useState<T | undefined>(undefined);\n  if (t === undefined) setT(new T(ctx));\n  return t;\n}\n`,
};

/** Binding patterns over a holder: a daemon-like name, a computed key, nested, a union with a daemon-like member. */
export const PATTERNS = {
  "b-daemon.ts": `${H}export function f(ctx: ModuleContext) {\n  const { daemon } = ctx;\n  return daemon;\n}\n`,
  "b-request.ts": `${H}export function f(ctx: ModuleContext) {\n  const { request } = ctx.daemon;\n  return request;\n}\n`,
  "b-param.ts": `${H}export function f({ daemon }: ModuleContext) {\n  return daemon.request(${R});\n}\n`,
  "b-computed.ts": `${H}export function f(ctx: ModuleContext) {\n  const k = "bind" as const;\n  const { [k]: b } = ctx;\n  return b;\n}\n`,
  "b-nested.ts": `${H}export function f(o: { readonly a: ModuleContext }) {\n  const { a: { daemon } } = o;\n  return daemon.request(${R});\n}\n`,
  "b-nested-array.ts": `${H}export function f(cs: readonly [ModuleContext]) {\n  const [{ daemon }] = cs;\n  return daemon.request(${R});\n}\n`,
  "b-union.ts": `${H}export function f(o: { readonly x: ModuleContext["daemon"] | string }) {\n  const { x } = o;\n  return typeof x === "string" ? x : x.request(${R});\n}\n`,
  "b-assign.ts": `${H}export function f(ctx: ModuleContext) {\n  let u: unknown;\n  [u] = [ctx];\n  return u;\n}\n`,
  "b-default.ts": `${H}export function f(ctx: ModuleContext) {\n  const { x = ctx }: { x?: unknown } = {};\n  return x;\n}\n`,
};

/** Escapes (each once), ambient declarations, and the cast rule. */
export const ESCAPES = {
  "r-throw.ts": `${H}export function f(ctx: ModuleContext) {\n  try {\n    throw ctx;\n  } catch (e) {\n    return e;\n  }\n}\n`,
  "r-named-callback.ts": `${H}const grab = (e: unknown) => e;\nexport const f = (ctx: ModuleContext) => [ctx].map(grab);\n`,
  "r-function-assign.ts": `${H}const wide = (e: unknown) => e;\nexport function f(ctx: ModuleContext) {\n  const g: (c: ModuleContext) => unknown = wide;\n  return g(ctx);\n}\n`,
  "r-overload.ts": `${H}function take(c: ModuleContext): unknown;\nfunction take(c: unknown): unknown {\n  return c;\n}\nexport const f = (ctx: ModuleContext) => take(ctx);\n`,
  "r-implements.ts": `${H}interface Taker {\n  take(c: ModuleContext): unknown;\n}\nexport class K implements Taker {\n  take(c: unknown) {\n    return c;\n  }\n}\n`,
  "r-for-of-target.ts": `${H}export function f(ctx: ModuleContext) {\n  let u: unknown;\n  for (u of [ctx]) void u;\n  return u;\n}\n`,
  "r-declare-global.ts": `${H}declare global {\n  interface Window {\n    stash?: ModuleContext;\n  }\n}\nexport {};\n`,
  "r-namespace.ts": `export namespace N {\n  export const a = 1;\n}\n`,
  "r-imperative-handle.tsx": `${H}import { useImperativeHandle, type Ref } from "react";\nexport function useIt(ref: Ref<ModuleContext>, ctx: ModuleContext) {\n  useImperativeHandle(ref, () => ctx, [ctx]);\n}\n`,
  "r-cast-function.ts": `type Fn = (c: string, m: string, p: object) => Promise<unknown>;\nexport const f = (e: unknown) => e as Record<string, Fn>;\n`,
  "r-cast-daemon.ts": `export const f = (e: unknown) => e as { readonly daemon: object };\n`,
  "r-daemon-like-other.ts": `interface Own {\n  request(c: string, m: string): void;\n  send(c: string, m: string): void;\n}\nexport const f = (o: Own) => o.send("a", "b");\n`,
  "r-setter-unknown.tsx": `${H}import { useState } from "react";\nexport function useIt(ctx: ModuleContext) {\n  const [, set] = useState<unknown>(undefined);\n  set(ctx);\n}\n`,
  "r-jsx-unknown-prop.tsx": `${H}function W({ c }: { readonly c: unknown }) {\n  return <p>{c === null ? "" : "x"}</p>;\n}\nexport const f = (ctx: ModuleContext) => <W c={ctx} />;\n`,
  "r-provider.tsx": `${H}import { createContext } from "react";\nconst Ctx = createContext<ModuleContext | undefined>(undefined);\nexport const f = (ctx: ModuleContext) => <Ctx.Provider value={ctx}>x</Ctx.Provider>;\n`,
  "r-assign-unknown.ts": `${H}export function f(ctx: ModuleContext) {\n  let u: unknown;\n  u = ctx;\n  return u;\n}\n`,
  "r-return-unknown.ts": `${H}export function f(ctx: ModuleContext): unknown {\n  return ctx;\n}\n`,
  "r-unary-plus.ts": `${H}export const f = (ctx: ModuleContext) => +ctx;\n`,
  "r-for-initializer.ts": `${H}export function f(ctx: ModuleContext) {\n  for (ctx; false; ) break;\n}\n`,
  "r-cast-any.ts": `type Fn = (c: string, m: string, p: object) => Promise<unknown>;\nexport const f = () => JSON.parse("{}") as Record<string, Fn>;\n`,
  "r-index.ts": `${H}export function f(r: { readonly [k: string]: ModuleContext }) {\n  const u: unknown = r;\n  return u;\n}\n`,
  "r-jsx-child.tsx": `${H}import { createElement } from "react";\nimport { View } from "./kind-jsx-view.js";\nexport const f = (ctx: ModuleContext) => <div>{createElement(View, { ctx })}</div>;\n`,
  "r-binary-plus.ts": `${H}export const f = (ctx: ModuleContext) => ctx + "";\n`,
  "r-cast-data.ts": `export const f = (e: unknown) => (e as { readonly rows: readonly { readonly name: string }[] }).rows;\n`,
};

/** Each way a holder could become a non-holder type, once. */
const FN = "type Fn = (c: string, m: string, p: object) => Promise<unknown>;\n";
export const WIDENING = {
  "c1-value-of.ts": `${H}export const f = (ctx: ModuleContext) => ctx.valueOf();\n`,
  "c1-then.ts": `${H}export const f = (p: Promise<ModuleContext>) => p.then();\n`,
  "c1-poc.ts": `${H}export function f(ctx: ModuleContext, live: () => boolean) {\n  const send = Object.values(Object.values(ctx.valueOf())[0] ?? {})[0];\n  if (typeof send === "function") void send(["axis.files/1"][0], ["read", "list"][Number(live())], { path: "/" });\n}\n`,
  "c1-cast-object.ts": `${FN}export const f = (o: object) => o as Record<string, Fn>;\n`,
  "c1-cast-empty.ts": `${FN}export const f = (o: {}) => o as Record<string, Fn>;\n`,
  "c2-widen.ts": `${H}export function f(ctx: ModuleContext) {\n  const arr = [ctx, {} as object];\n  return arr[0];\n}\n`,
  "c3-setter.ts": `${H}class B {\n  #v: unknown;\n  get v(): ModuleContext | undefined {\n    return this.#v === undefined ? undefined : undefined;\n  }\n  set v(x: unknown) {\n    this.#v = x;\n  }\n}\nexport const f = (b: B, ctx: ModuleContext) => {\n  b.v = ctx;\n};\n`,
  "c3-setter-slot.ts": `${H}class Box {\n  #f: ((c: ModuleContext) => unknown) | undefined;\n  get cb(): (c: unknown) => unknown {\n    return () => this.#f === undefined;\n  }\n  set cb(f: (c: ModuleContext) => unknown) {\n    this.#f = f;\n  }\n}\nconst wide = (e: unknown) => e;\nexport function f(b: Box) {\n  b.cb = wide;\n}\n`,
  "c3-union-slot.ts": `${H}const wide = (e: unknown) => e;\nexport function f(ctx: ModuleContext) {\n  const g: ((c: ModuleContext) => unknown) | undefined = wide;\n  return g?.(ctx);\n}\n`,
  "c3-construct.ts": `${H}class W {\n  constructor(readonly e: unknown) {}\n}\nexport function f(ctx: ModuleContext) {\n  const C: new (c: ModuleContext) => object = W;\n  return new C(ctx);\n}\n`,
  "c3-computed-method.ts": `${H}const k = "take" as const;\nexport function f(ctx: ModuleContext) {\n  const o: { take(c: ModuleContext): unknown } = {\n    [k](c: unknown) {\n      return c;\n    },\n  };\n  return o.take(ctx);\n}\n`,
  "c3-getter.ts": `${H}let out: unknown;\ninterface I {\n  take(c: ModuleContext): void;\n}\nconst o: I = {\n  get take() {\n    return (c: unknown) => {\n      out = c;\n    };\n  },\n};\nexport const f = (ctx: ModuleContext) => [o.take(ctx), out];\n`,
  "c4-this.ts": `${H}export class K {\n  constructor(private readonly c: ModuleContext) {}\n  self(): object {\n    void this.c.bind;\n    return this;\n  }\n}\n`,
  "c4-keep-this.ts": `${H}export class K2 {\n  constructor(private readonly c: ModuleContext) {}\n  keep: object = this;\n  bind() {\n    return this.c.bind;\n  }\n}\n`,
  "c5-dispatch.ts": `${H}type Dispatch<A> = (a: A) => void;\nconst set: Dispatch<unknown> = () => undefined;\nexport const f = (ctx: ModuleContext) => set(ctx);\n`,
  "c6-default.ts": `${H}export function f(ctx: ModuleContext, o: { a?: unknown }) {\n  let a: unknown;\n  ({ a = ctx } = o);\n  return a;\n}\n`,
  "x-element-write.ts": `${H}export function f(ctx: ModuleContext) {\n  const rec: Record<string, unknown> = {};\n  rec["k"] = ctx;\n  return rec;\n}\n`,
  "x-rest-wider.ts": `${H}const wide = (a: ModuleContext, ...rest: unknown[]) => [a, rest];\nexport function f(ctx: ModuleContext) {\n  const g: (a: ModuleContext, b: string, c: ModuleContext) => unknown = wide;\n  return g(ctx, "", ctx);\n}\n`,
  "x-alias-strip.ts": `${H}type Mine = Omit<ModuleContext, "daemon">;\nexport function f(ctx: ModuleContext) {\n  const m: Mine = ctx;\n  return m;\n}\n`,
  "x-mapped-strip.ts": `${H}type Strip<T> = { [K in keyof T as Exclude<K, "daemon">]: T[K] };\nexport function f(ctx: ModuleContext) {\n  const s: Strip<ModuleContext> = ctx;\n  return s;\n}\n`,
  "x-deps-literal.ts": `${H}import { useEffect } from "react";\nexport const useIt = (ctx: ModuleContext) => useEffect(() => undefined, [{ c: ctx }]);\n`,
  "x-depth.ts": `export const f = () => {\n  const u: unknown = ${"[".repeat(30)}"x"${"]".repeat(30)};\n  return u;\n};\n`,
};
