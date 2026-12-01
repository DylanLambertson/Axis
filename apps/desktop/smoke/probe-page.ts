// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The probe page: the renderer entry of the probe smokes' bundles only (smoke/probe-app.mjs builds them into a temporary app;
// test/probe-page-bundle.test.mjs holds it out of the product and smoke bundles). Unlike the product entry it makes no
// handoff: it never calls the preload's `private()`, so the probe's own page scripts (main/connect-probe.ts PROBE_PRIVATE) make
// the document's one handoff and read main's answers on their own private port. Nothing else runs here.
document.documentElement.dataset.axisProbePage = "AXIS_PROBE_PAGE";
