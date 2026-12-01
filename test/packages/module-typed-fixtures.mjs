// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The module sources the typed module rule's tests put in the files module's src/ (each its own file, one Program per set).
// Every fixture type-checks, so the rule (not a diagnostic) is what refuses it. `bad` fixtures send a pair the syntax rule
// cannot see or let the daemon leave the module's typed hands; `ok` fixtures hold the context in a container or a generic
// and still reach the daemon only as `<x>.daemon.request(<literal>, <literal>, ...)`.

const H = 'import type { ModuleContext } from "@axis/shell-sdk";\n';
const R = '"axis.files/1", "list", {}';

/** The four forms the syntax rule passed (a const key, a template key, a const key on the context, a cast key). */
export const GAPS = {
  "gap-const-key.ts": `${H}export function f(ctx: ModuleContext) {\n  const k = "request";\n  return ctx.daemon[k]("axis.git/1", "push", {});\n}\n`,
  "gap-template-key.ts": `${H}export function f(ctx: ModuleContext) {\n  return ctx.daemon[\`req\${"uest"}\` as const]("axis.git/1", "push", {});\n}\n`,
  "gap-daemon-key.ts": `${H}export function f(ctx: ModuleContext) {\n  const k = "daemon";\n  return ctx[k].request("axis.git/1", "push", {});\n}\n`,
  "gap-alias.ts": `${H}export function f(ctx: ModuleContext, c: string, m: string) {\n  const x = ctx[("dae" + "mon") as "daemon"];\n  return x.request(c, m, {});\n}\n`,
};

/** Containers and generics that keep the context typed but are neither of the two exact types: each refused, but for
 * `Pick<ModuleContext, "daemon">` and an optional ModuleContext. */
export const WIDER = {
  "ok-extends.ts": `${H}export function g<T extends ModuleContext>(c: T) {\n  return c.daemon.request(${R});\n}\nexport const call = (ctx: ModuleContext) => g(ctx);\n`,
  "ok-pick.ts": `${H}export const f = (c: Pick<ModuleContext, "daemon">) => c.daemon.request(${R});\nexport const call = (ctx: ModuleContext) => f(ctx);\n`,
  "ok-mapped.ts": `${H}type M = { readonly [K in keyof ModuleContext]: ModuleContext[K] };\nexport function f(ctx: ModuleContext) {\n  const m: M = ctx;\n  return m.daemon.request(${R});\n}\n`,
  "ok-intersection.ts": `${H}export function f(ctx: ModuleContext & { readonly tag: 1 }) {\n  return ctx.daemon.request(${R});\n}\n`,
  "ok-union.ts": `${H}export function f(ctx: ModuleContext | undefined) {\n  return ctx?.daemon.request(${R});\n}\n`,
  "ok-return-type.ts": `${H}const make = (ctx: ModuleContext) => ctx;\nexport function f(ctx: ModuleContext) {\n  const r: ReturnType<typeof make> = make(ctx);\n  return r.daemon.request(${R});\n}\n`,
  "ok-class.ts": `${H}export class C {\n  constructor(private readonly c: ModuleContext) {}\n  go() {\n    return this.c.daemon.request(${R});\n  }\n}\nexport const make = (ctx: ModuleContext) => new C(ctx);\n`,
  "ok-array.ts": `${H}export function f(ctx: ModuleContext) {\n  const a = [ctx];\n  return a[0]?.daemon.request(${R});\n}\n`,
  "ok-object.ts": `${H}export function f(ctx: ModuleContext) {\n  const o = { ctx };\n  const { bind, ...rest } = ctx;\n  return [bind, rest.daemon.request(${R}), o.ctx.daemon.request(${R})];\n}\n`,
};

/** The same containers and generics, each misused once: the daemon read by key, or the holder widened. */
export const LEAKS = {
  "leak-extends.ts": `${H}export function g<T extends ModuleContext>(c: T, k: "daemon") {\n  return c[k].request(${R});\n}\n`,
  "leak-generic.ts": `${H}function id<T>(x: T): T {\n  return x;\n}\nexport const h = (ctx: ModuleContext) => id(ctx).daemon.request(${R});\n`,
  "leak-pick.ts": `${H}export const f = (c: Pick<ModuleContext, "daemon">) => c["daemon"].request(${R});\n`,
  "leak-mapped.ts": `${H}type M = { readonly [K in keyof ModuleContext]: ModuleContext[K] };\nexport function f(ctx: ModuleContext) {\n  const m: M = ctx;\n  const u: Record<string, unknown> = m;\n  return u;\n}\n`,
  "leak-intersection.ts": `${H}export function f(ctx: ModuleContext & { readonly tag: 1 }, k: "daemon") {\n  return ctx[k].request(${R});\n}\n`,
  "leak-union.ts": `${H}export function f(ctx: ModuleContext | undefined, k: "daemon") {\n  return ctx?.[k].request(${R});\n}\n`,
  "leak-return-type.ts": `${H}export function f(ctx: ModuleContext) {\n  const make = () => ctx;\n  const u: unknown = make;\n  return u;\n}\n`,
  "leak-class.ts": `${H}export class C {\n  constructor(private readonly c: ModuleContext) {}\n  go(k: "request") {\n    return this.c.daemon[k](${R});\n  }\n}\nexport const keep = (ctx: ModuleContext): unknown => new C(ctx);\n`,
  "leak-array.ts": `${H}export function f(ctx: ModuleContext) {\n  const u: unknown = [ctx];\n  return u;\n}\n`,
  "leak-object.ts": `${H}export function f(ctx: ModuleContext) {\n  const u: object = { ctx };\n  const { daemon } = ctx;\n  return [u, daemon];\n}\n`,
  "leak-map-held.ts": `${H}export function f(ctx: ModuleContext) {\n  const m = new Map<string, ModuleContext>([["a", ctx]]);\n  return m.get("a")?.daemon.request(${R});\n}\n`,
  "leak-map.ts": `${H}export function f(ctx: ModuleContext) {\n  const m = new Map<string, ModuleContext>([["a", ctx]]);\n  const u: unknown = m;\n  return u;\n}\n`,
  "leak-method.ts": `${H}function take(o: { readonly cb: (c: ModuleContext) => void }, ctx: ModuleContext) {\n  o.cb(ctx);\n}\nexport const t = (ctx: ModuleContext) => take({ cb(c: unknown) { void c; } }, ctx);\n`,
  "leak-deep.ts": `${H}export function f(ctx: ModuleContext) {\n  const u: unknown = ${"[".repeat(30)}ctx${"]".repeat(30)};\n  return u;\n}\n`,
  "leak-record.ts": `${H}export function f(r: Record<string, ModuleContext>) {\n  const u: unknown = r;\n  return u;\n}\n`,
  "leak-partial.ts": `${H}export function f(p: Partial<{ readonly c: ModuleContext }>) {\n  const u: unknown = p;\n  return u;\n}\n`,
  "leak-giver.ts": `${H}export function f(ctx: ModuleContext) {\n  const give = (cb: (c: ModuleContext) => void) => cb(ctx);\n  const u: unknown = give;\n  return u;\n}\n`,
  "leak-rest.ts": `${H}function g<T>(a: number, ...xs: T[]) {\n  return [a, xs.length];\n}\nexport const h = (ctx: ModuleContext) => g<ModuleContext | number>(1, 2, ctx);\n`,
  "leak-shorthand.ts": `${H}export function f(ctx: ModuleContext, keep: ModuleContext) {\n  const o: { readonly ctx: unknown; readonly keep: ModuleContext } = { ctx, keep };\n  return o;\n}\n`,
  "leak-callback.ts": `${H}function take(cb: (c: ModuleContext) => void, ctx: ModuleContext) {\n  cb(ctx);\n}\nexport const t = (ctx: ModuleContext) => take((c: unknown) => void c, ctx);\n`,
  "leak-props.tsx": `${H}import { createElement } from "react";\nfunction V({ c }: { readonly c: unknown }) {\n  return c === null ? null : null;\n}\nexport const e = (ctx: ModuleContext) => createElement(V, { c: ctx });\n`,
  "leak-narrowed.ts": `${H}export function f(xs: readonly ModuleContext[] | { readonly none: true }) {\n  return Array.isArray(xs) ? xs : [];\n}\n`,
};

/** Each escape hatch the rule refuses in a module's source. */
export const HATCHES = {
  "hatch-ts-ignore.ts": "// @ts-ignore\nexport const a = 1;\n",
  "hatch-ts-expect-error.ts": "// @ts-expect-error\nexport const a: string = 1;\n",
  "hatch-ts-nocheck.ts": "// @ts-nocheck\nexport const a = 1;\n",
  "hatch-any.ts": "export const a = (x: any) => x;\n",
  "hatch-as.ts": `${H}export const a = (ctx: ModuleContext) => ctx as unknown;\n`,
  "hatch-angle.ts": `${H}export const a = (ctx: ModuleContext) => <unknown>ctx;\n`,
  "hatch-satisfies.ts": `${H}export const a = (ctx: ModuleContext) => ctx satisfies unknown;\n`,
  "hatch-non-null.ts": `${H}export const a = (ctx: ModuleContext | undefined) => ctx!.daemon.request(${R});\n`,
  "hatch-import.ts": 'export const a = () => import("./text.js");\n',
  "hatch-arguments.ts": `${H}export function a(ctx: ModuleContext) {\n  return [ctx, arguments.length];\n}\n`,
  "hatch-values.ts": `${H}export const a = (ctx: ModuleContext) => Object.values(ctx);\n`,
  "hatch-entries.ts": `${H}export const a = (ctx: ModuleContext) => Object.entries(ctx.daemon);\n`,
  "hatch-assign.ts": `${H}export const a = (ctx: ModuleContext) => Object.assign({}, ctx);\n`,
  "hatch-descriptor.ts": `${H}export const a = (ctx: ModuleContext) => Object.getOwnPropertyDescriptor(ctx, "daemon");\n`,
  "hatch-descriptors.ts": `${H}export const a = (ctx: ModuleContext) => Object.getOwnPropertyDescriptors(ctx);\n`,
  "hatch-from-entries.ts": `${H}export const a = (ctx: ModuleContext) => Object.fromEntries([["d", ctx.daemon]]);\n`,
  "hatch-keys.ts": `${H}export const a = (ctx: ModuleContext) => Object.keys(ctx);\n`,
  "hatch-spread.ts": `${H}export const a = (ctx: ModuleContext) => ({ ...ctx });\n`,
  "hatch-spread-array.ts": `${H}export const a = (ctx: ModuleContext) => [...[ctx]];\n`,
  "hatch-stringify.ts": `${H}export const a = (ctx: ModuleContext) => JSON.stringify(ctx);\n`,
  "hatch-daemon-value.ts": `${H}export const a = (ctx: ModuleContext) => ctx.daemon.request;\n`,
};

/** The two allowed flows out of the module, and the places next to them that stay refused. */
export const SINKS = {
  "sink-deps.ts": `${H}import { useEffect, useMemo } from "react";\nexport function useIt(ctx: ModuleContext) {\n  useEffect(() => undefined, [ctx]);\n  return useMemo(() => 1, [ctx]);\n}\n`,
  "sink-route.ts": `${H}export function bindIt(ctx: ModuleContext) {\n  ctx.bind.route("r", () => ({ ctx }));\n}\n`,
  "sink-state.ts": `${H}import { useState } from "react";\nexport function useIt(ctx: ModuleContext) {\n  return useState<unknown>(ctx);\n}\n`,
  "sink-own-hook.ts": `${H}function useEffect(run: () => void, deps: readonly unknown[]) {\n  return [run, deps];\n}\nexport const useIt = (ctx: ModuleContext) => useEffect(() => undefined, [ctx]);\n`,
  "sink-array-not-deps.ts": `${H}import { useState } from "react";\nexport const useIt = (ctx: ModuleContext) => useState<unknown>([ctx]);\n`,
};
