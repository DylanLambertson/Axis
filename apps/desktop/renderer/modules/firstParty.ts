// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The first-party modules (renderer-lockdown.md, the trust decision): modules run in the shell's own page and realm, so until
// each runs in its own realm only modules reviewed in this repository may load. The registry refuses any other id
// (`id_not_allowed`). A new module is a reviewed change here, in the module table and in the module package list
// (test/packages/renderer-packages.mjs MODULE_PACKAGES); test/packages/module-boundary.test.mjs keeps the three equal.

export const FIRST_PARTY_MODULES: ReadonlySet<string> = new Set(["axis.files"]);
