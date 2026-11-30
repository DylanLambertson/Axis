// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// `@axis/shell-core/testing` (OS-5b): the fake daemon client and its recorded scenarios, for tests and development builds.
// Never imported by the package root, so the production renderer cannot reach it (apps/desktop/test/bundle.test.mjs).
export { AxisFakeDaemonClient, type IAxisFakeCall, type IAxisFakeOptions } from './axisFakeDaemon.js';
export { AXIS_FAKE_SCENARIOS, CAPPED_SCENARIO, DEMO_SCENARIO, EMPTY_SCENARIO, HOSTILE_TEXT_SCENARIO, type AxisFakeReply, type AxisFakeScenario } from './axisFakeScenarios.js';
export { AXIS_FAKE_PROJECT_OUTCOMES, AxisFakeProjectBridge } from './axisFakeProjectBridge.js';
export { AXIS_FAKE_CONTRACTS_WITHOUT_FILES, AXIS_FAKE_FILES_PAGE, AXIS_FAKE_HOSTILE_NAME } from './axisFakeFiles.js';
