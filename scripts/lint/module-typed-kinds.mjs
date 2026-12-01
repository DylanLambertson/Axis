// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The typed module rule's identification (module-typed.mjs): which types are the daemon's, by structure, so a type the
// module declares itself is held to the same rule as the SDK's. Types only IDENTIFY a holder; where a holder may stand is
// decided by module-typed-exact.mjs.
// - daemon-like: a type with a `request` member;
// - context-like: a type with a `daemon` member that is daemon-like;
// - holds: daemon-like, context-like, or a member, index, type argument, alias argument, call/construct signature (its
//   return and parameter types) or type parameter constraint (so `this` in a class whose instance holds) of it holds. A type declared in the module's own sources or the SDK is walked in full; a
//   library type (the Program's external libraries and default libs) by its type arguments, alias arguments, index types and
//   its own signatures, not its members (a library member cannot hold a value the module put in unless one of those does).
//   A walk deeper than MAX_DEPTH counts as holding (fail closed).
// - callable: a type with a call or construct signature, or a `request` or `daemon` member, anywhere in the same walk (a
//   cast from unknown or any may only target a type that is not).
import ts from "typescript6";

export const MAX_DEPTH = 24;

export function typeKinds(checker, program, srcDir) {
  const parts = (t) => (t.isUnion() || t.isIntersection() ? t.types.flatMap(parts) : [t]);
  const prop = (t, name) => {
    for (const p of parts(t)) {
      const s = checker.getPropertyOfType(p, name); // a type parameter's are its constraint's
      if (s !== undefined) return s;
    }
    return undefined;
  };
  const typeOf = (s) => checker.getTypeOfSymbol(s);
  const daemonLike = (t) => parts(t).some((p) => prop(p, "request") !== undefined);
  const hasDaemon = (t) => prop(t, "daemon") !== undefined;
  const contextLike = (t) => parts(t).some((p) => { const d = prop(p, "daemon"); return d !== undefined && daemonLike(typeOf(d)); });
  /** A declaration in a library: an external library or a default lib file, never a file of the module's own sources. */
  const inLib = (decl) => {
    const sf = decl.getSourceFile();
    if (sf.fileName.startsWith(srcDir)) return false;
    return program.isSourceFileDefaultLibrary(sf) || program.isSourceFileFromExternalLibrary(sf);
  };
  const own = (t) => { const decls = (t.aliasSymbol ?? t.getSymbol())?.declarations ?? []; return decls.length === 0 || !decls.some(inLib); };
  const signatures = (a) => [ts.SignatureKind.Call, ts.SignatureKind.Construct].flatMap((k) => checker.getSignaturesOfType(a, k));
  /** The types a walk visits next from `p` (one part), and whether `p` itself has signatures. */
  const inner = (p) => {
    const a = p;
    const ref = (p.flags & ts.TypeFlags.Object) !== 0 && (p.objectFlags & ts.ObjectFlags.Reference) !== 0;
    // An alias's arguments count only for a library alias (Partial, Record, Readonly, whose members are not walked): an alias
    // the module declares is judged by its own members, so a mapped type that drops `daemon` does not hold.
    const mine = (p.flags & ts.TypeFlags.Object) !== 0 && own(p);
    const next = [...(ref ? checker.getTypeArguments(p) : []), ...(mine ? [] : (p.aliasTypeArguments ?? [])), ...checker.getIndexInfosOfType(a).map((i) => i.type)];
    const sigs = (p.flags & ts.TypeFlags.Object) !== 0 ? signatures(a) : [];
    for (const s of sigs) next.push(checker.getReturnTypeOfSignature(s), ...s.parameters.map(typeOf));
    // A type parameter holds when its constraint does: `T extends ModuleContext`, and `this` in a class whose instance holds.
    const c = (p.flags & ts.TypeFlags.TypeParameter) !== 0 ? checker.getBaseConstraintOfType(p) : undefined;
    if (c !== undefined) next.push(c);
    if (mine) next.push(...checker.getPropertiesOfType(a).map(typeOf));
    return { next, sigs: sigs.length > 0 };
  };
  const walker = (stop) => {
    const memo = new Map();
    const go = (t, depth) => {
      if (memo.has(t.id)) return memo.get(t.id);
      if (depth > MAX_DEPTH) return true;
      memo.set(t.id, false); // a cycle back to a type in progress adds nothing
      let r = stop(t);
      for (const p of parts(t)) {
        if (r) break;
        const { next, sigs } = inner(p);
        r = (stop === callableStop && sigs) || next.some((x) => go(x, depth + 1));
      }
      memo.set(t.id, r);
      return r;
    };
    return (t) => go(t, 0);
  };
  const holdsStop = (t) => daemonLike(t) || contextLike(t);
  const callableStop = (t) => prop(t, "request") !== undefined || hasDaemon(t);
  return { daemonLike, hasDaemon, contextLike, holds: walker(holdsStop), callable: walker(callableStop), inLib, parts };
}
