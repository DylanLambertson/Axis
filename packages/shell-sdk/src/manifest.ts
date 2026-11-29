// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// The module manifest of the own shell, version 1 (ADR 0011 Decision 3; shell-modules.md section 2). A manifest is data
// only, in its own file of the module package, read by the registry once as a snapshot (reader.ts).

export type NavIcon = "files" | "changes" | "terminal" | "diff" | "code" | "generic";
export type IntentName = "openFile" | "openDiff" | "openTerminal";

export interface NavItem {
  readonly id: string;
  readonly title: string;
  readonly icon: NavIcon;
  /** One of this manifest's routes without `workspace`. */
  readonly route: string;
  readonly order?: number;
}

export interface Route {
  readonly id: string;
  readonly title: string;
  /** The route takes a workspace id: `#/m/<name>/<id>/<workspaceId>`. */
  readonly workspace?: boolean;
}

export interface WorkspaceTab {
  readonly id: string;
  readonly title: string;
  /** One of this manifest's routes with `workspace: true`. */
  readonly route: string;
  readonly order?: number;
}

export interface Section {
  readonly id: string;
  readonly title: string;
  readonly order?: number;
}

export interface CommandContribution {
  readonly id: string;
  readonly title: string;
  /** `@axis/ui`'s chord syntax; the command registry refuses the same gesture in the same scope. */
  readonly chord?: string;
}

export type SettingContribution =
  | { readonly id: string; readonly title: string; readonly type: "boolean"; readonly default: boolean }
  | { readonly id: string; readonly title: string; readonly type: "enum"; readonly default: string; readonly values: readonly string[] };

export interface IntentHandler {
  readonly intent: IntentName;
  /** 0 to 100; the highest enabled handler wins, a tie goes to the module listed first. */
  readonly priority: number;
}

export interface ModuleManifest {
  readonly manifestVersion: 1;
  /** `axis.<name>`: internal, never shown. */
  readonly id: string;
  /** The module's own version, `MAJOR.MINOR.PATCH`; shown nowhere. */
  readonly version: string;
  readonly title: string;
  readonly requires: {
    /** Each contract with its major version and the methods the module calls: `{ "axis.files/1": ["list", "stat", "read"] }`. */
    readonly contracts: Readonly<Record<string, readonly string[]>>;
    readonly topics?: readonly string[];
    readonly services?: readonly "terminal-sessions"[];
  };
  readonly contributes: {
    readonly navItems?: readonly NavItem[];
    readonly routes?: readonly Route[];
    readonly workspaceTabs?: readonly WorkspaceTab[];
    readonly projectHomeSections?: readonly Section[];
    readonly commands?: readonly CommandContribution[];
    readonly settings?: readonly SettingContribution[];
    readonly intents?: readonly IntentHandler[];
  };
}

/** The limits of section 2.2; one over refuses the whole manifest. */
export const LIMITS = Object.freeze({
  modules: 16,
  contracts: 8,
  methods: 16,
  topics: 8,
  navItems: 4,
  routes: 16,
  workspaceTabs: 8,
  projectHomeSections: 8,
  commands: 64,
  settings: 32,
  intents: 8,
  enumValues: 8,
  title: 48,
  string: 128,
  depth: 6,
});

export const NAV_ICONS: readonly NavIcon[] = Object.freeze(["files", "changes", "terminal", "diff", "code", "generic"]);
export const INTENT_NAMES: readonly IntentName[] = Object.freeze(["openFile", "openDiff", "openTerminal"]);
