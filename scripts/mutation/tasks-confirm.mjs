// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
//
// Mutation run for the tasks content hooks' refusal of a call the handler is certain to refuse (tasks/confirm.ts
// certainRefusal): no challenge and no native dialog for an unknown task or a worker the handler would not use.
//
//   npm run build && node scripts/mutation/tasks-confirm.mjs "$PWD"
import { runMutants } from "./run.mjs";
const root = process.argv[2];
const D = `${root}/packages/daemon-host/dist`;
const F = { c: `${D}/src/tasks/confirm.js` };
const T = { c: [`${D}/test/tasks-native.test.js`] };
const M = [
  ["c", "the refusal never thrown (a dialog is drawn)", "if (refused !== undefined)\n                    throw new DaemonError(refused.code, \"Refused\", { reason: refused.reason });", ""],
  ["c", "the refusal thrown as an opaque error", "throw new DaemonError(refused.code, \"Refused\", { reason: refused.reason });", "throw new Error(\"refused\");"],
  ["c", "an unknown task accepted", "        if (e instanceof TasksRefusal)\n            return { code: \"E_NOT_FOUND\", reason: \"not_found\" };", "        if (e instanceof TasksRefusal)\n            return undefined;"],
  ["c", "an archived worker accepted", "a === undefined || a.archived || a.projectId", "a === undefined || a.projectId"],
  ["c", "a worker of another project accepted", " || a.projectId !== s.task.projectId)", ")"],
  ["c", "an unknown worker accepted", "if (a === undefined || a.archived", "if (a.archived"],
  ["c", "a usable worker refused too", "        return { code: \"E_CONFLICT\", reason: \"worker_unavailable\" };\n    return undefined;", "        return { code: \"E_CONFLICT\", reason: \"worker_unavailable\" };\n    return { code: \"E_CONFLICT\", reason: \"worker_unavailable\" };"],
  ["c", "a store error read as not found", "    catch (e) {\n        if (e instanceof TasksRefusal)\n            return { code: \"E_NOT_FOUND\", reason: \"not_found\" };\n        throw e; // a store that cannot answer is not \"not found\"\n    }", "    catch (e) {\n        return { code: \"E_NOT_FOUND\", reason: \"not_found\" };\n    }"],
  ["c", "a delete of an unknown task accepted", "if (method === \"delete\")\n        return journal.tasks.get(taskId) === undefined ? { code: \"E_NOT_FOUND\", reason: \"not_found\" } : undefined;", "if (method === \"delete\")\n        return undefined;"],
  ["c", "the refused call still digested and previewed", "if (refused !== undefined)\n                    throw new DaemonError(refused.code, \"Refused\", { reason: refused.reason });\n                const { digest, text }", "const { digest, text }"],
];
runMutants({ root, files: F, tests: T, mutants: M });
