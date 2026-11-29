// Copyright (c) 2026 Dylan Lambertson. All rights reserved.
// OS-14a: the renderer's files readers (@axis/shell-core axisFilesReplies.ts) hold the protocol's caps, pinned over the BUILT
// packages, so a change to packages/protocol/src/files.ts fails here instead of making the readers drop valid replies or
// accept looser ones.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FILES_CURSOR_RE, MAX_FILES_DISPLAY_NAME, MAX_FILES_PAGE, MAX_FILES_RULE_LABEL, MAX_FILES_TEXT_BYTES, filesStatResponseSchema } from "@axis/protocol";
import { AXIS_FILES_CURSOR, AXIS_FILES_DISPLAY_NAME, AXIS_FILES_PAGE, AXIS_FILES_RULES, AXIS_FILES_RULE_LABEL, AXIS_FILES_TEXT_BYTES } from "@axis/shell-core";

test("the files readers' caps are the protocol's", () => {
  assert.equal(AXIS_FILES_PAGE, MAX_FILES_PAGE);
  assert.equal(AXIS_FILES_DISPLAY_NAME, MAX_FILES_DISPLAY_NAME);
  assert.equal(AXIS_FILES_TEXT_BYTES, MAX_FILES_TEXT_BYTES);
  assert.equal(AXIS_FILES_RULE_LABEL, MAX_FILES_RULE_LABEL);
  assert.equal(AXIS_FILES_CURSOR.source, FILES_CURSOR_RE.source);
});

test("the rule label count is the protocol's: its schema takes exactly AXIS_FILES_RULES labels and refuses one more", () => {
  const stat = (n) => ({ kind: "file", size: 0, executable: false, version: "a".repeat(64), sensitive: false, protectedPath: n > 0, protectedRules: Array.from({ length: n }, (_, i) => `r${i}`) });
  assert.equal(filesStatResponseSchema.safeParse(stat(AXIS_FILES_RULES)).success, true);
  assert.equal(filesStatResponseSchema.safeParse(stat(AXIS_FILES_RULES + 1)).success, false);
});
