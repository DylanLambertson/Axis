// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// @axis/shell-sdk: the module system of the own shell (OS-7; shell-modules.md): the manifest and its one-time reader, the
// registry, the module host with its lifecycle and activation context, and intents. A module imports this package's types;
// the app's module table and the host are the only runtime users.
export type { CommandContribution, IntentHandler, IntentName, ModuleManifest, NavIcon, NavItem, Route, Section, SettingContribution, WorkspaceTab } from "./manifest.js";
export { INTENT_NAMES, LIMITS, NAV_ICONS } from "./manifest.js";
export { CORE_IDS, DAEMON_CODES, DaemonError, type DaemonCode, MODULE_CODES, MODULE_ID, ModuleError, SUFFIX, type ModuleCode, type ModuleDiagnostic } from "./ids.js";
export { CORE_ONLY_CONTRACTS, CORE_ONLY_TOPICS, EVENT_TOPICS, MODULE_CONTRACTS, SERVICE_ONLY_METHODS } from "./contracts.js";
export { readManifest } from "./reader.js";
export { DATA_LIMITS, readData } from "./snapshot.js";
export { contributionId, registerModules, routePath, type ModuleEntry, type RegisteredModule, type Registration } from "./registry.js";
export { FILE_ID, MAX_LINE, MAX_PATH_BYTES, TERMINAL_ID, WORKSPACE_ID, isWorktreePath, readIntentPayload, type IntentPayload } from "./intents.js";
export { ACTIVATE_TIMEOUT_MS, HANDLER_TIMEOUT_MS, ModuleHost, type HostTimers, type DispatchResult, type Disposable, type HostPorts, type ModuleContext, type ModuleState, type SendResult } from "./host.js";

/** The package's API version: 1 with the module host (OS-7). */
export const SHELL_SDK_API_VERSION = 1;
