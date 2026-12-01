// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// DC-1a PR 5b: the one place axis.files/1 is assembled. A host calls it ONCE with the host's ONE files call limit (32 calls,
// 8 per project), which the discard's file system shares (DC-4f): one number for a project's file pressure. The reveal row
// goes to the host's audit writer, and a write that fails fails the read.
import type { AuditEventInput } from "@axis/audit";
import type { Handler } from "@axis/daemon";
import type { AdmissionJournal, FilesCallLimit } from "./bindings/files-admission.js";
import type { BrokerFs } from "./bindings/files-fs.js";
import { createFilesService } from "./bindings/files.js";
import { createFilesAuditSink, createFilesHandlers } from "./handlers/files.js";

export interface FilesServingDeps {
  readonly journal: AdmissionJournal;
  readonly platform: NodeJS.Platform;
  readonly uid: number | undefined;
  /** The host's audit log: `append` throws when the row cannot be written. */
  readonly audit: { append(event: AuditEventInput): unknown };
  /** Told after each row, as every host audit writer is (the anchor schedule). */
  readonly noteWrite: () => void;
  /** The host's one files call limit, shared with the discard's file system (built once by the composition). */
  readonly limit: FilesCallLimit;
  /** Tests only. */
  readonly fs?: BrokerFs;
}
export interface FilesServing {
  readonly limit: FilesCallLimit;
  readonly handlers: { readonly list: Handler; readonly stat: Handler; readonly read: Handler };
}

export function createFilesServing(deps: FilesServingDeps): FilesServing {
  const limit = deps.limit;
  const files = createFilesService({ journal: deps.journal, limit, platform: deps.platform, uid: deps.uid, ...(deps.fs === undefined ? {} : { fs: deps.fs }) });
  const audit = createFilesAuditSink({
    append: (e) => {
      const row = deps.audit.append(e);
      deps.noteWrite();
      return row;
    },
  });
  return { limit, handlers: createFilesHandlers({ files, audit }) };
}
