// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// Every sentence the files module shows: a closed table. No text from the daemon is shown except the names the core's
// readers cleaned (project names, branches, entry display names) and a file's text, which only ever goes in a <pre>.
import { DaemonError, ModuleError } from "@axis/shell-sdk";

export const TEXT = Object.freeze({
  notAvailable: "Files are not available on this system.",
  notConnected: "Not connected to the service.",
  unavailableNow: "Files are not available right now. Try again in a moment.",
  busy: "Busy: another list or file is still loading. Try again in a moment.",
  gone: "That is not here any more.",
  unreadable: "This could not be read from the service.",
  sensitive: "Sensitive file: not shown.",
  notShown: "Not shown here",
  loading: "Loading…",
  noProjects: "No projects yet.",
  noWorkspaces: "No workspaces.",
  empty: "This folder is empty.",
  more: "Show more",
  retry: "Try again",
  suspicious: "This file holds hidden or direction-changing characters. It is shown as it is.",
  root: "Files",
  up: "Up",
  open: "Open",
  outside: "Link (points outside the project)",
  inside: "Link",
  other: "Special file",
  unnamed: "This name cannot be opened from here.",
  notOpenable: "This cannot be opened from here.",
  capped: "More entries are not loaded here.",
  folderShown: "Folder shown.",
  fileShown: "File shown.",
  workspace: "Workspace",
});

/** The sentence for a failed call: a closed code in, a fixed sentence out; never the error's own text. */
export function failureText(error: unknown): string {
  const code = error instanceof DaemonError || error instanceof ModuleError ? error.code : undefined;
  if (code === "E_VERSION_UNSUPPORTED") return TEXT.notAvailable;
  if (code === "E_BACKPRESSURE") return TEXT.busy;
  if (code === "E_NOT_FOUND") return TEXT.gone;
  // This side's own "not connected" (lower case) is not the daemon's E_UNAVAILABLE answer: the files service also answers
  // E_UNAVAILABLE past its call budget (files-contract.md, "The budget"), so the daemon's code gets the neutral sentence.
  if (code === "unavailable") return TEXT.notConnected;
  if (code === "E_UNAVAILABLE") return TEXT.unavailableNow;
  // Refused here, before anything was sent (a path the core will not send, such as one too deep or not well formed).
  if (code === "E_INVALID_ARGUMENT" || code === "E_POLICY_DENIED") return TEXT.notOpenable;
  return TEXT.unreadable;
}

/** A size for "Not shown here": bytes, KB or MB, from a count. */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
