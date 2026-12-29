import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { settingsSchema } from "@rivnote/contracts";
import { RivnoteDatabase } from "./database.ts";

test("appearance choices and custom colors survive reopening the local database", () => {
  const parent = process.env.RIVNOTE_TEST_ROOT;
  assert.ok(parent, "RIVNOTE_TEST_ROOT must point to task-owned disk-backed storage");
  const directory = mkdtempSync(join(parent, "appearance-"));
  const filename = join(directory, "rivnote.sqlite");
  let database = new RivnoteDatabase(filename);
  try {
    const settings = settingsSchema.parse({ ...database.snapshot().settings, uiPreset: "studio", colorPreset: "Forest", rounding: "rounded",
      themeColors: { dark: { primary: "#123456" }, light: { background: "#f0f0f0" } } });
    database.execute({ type: "settings.save", settings });
    database.close();
    database = new RivnoteDatabase(filename);
    assert.equal(database.snapshot().settings.uiPreset, "studio");
    assert.equal(database.snapshot().settings.colorPreset, "Forest");
    assert.equal(database.snapshot().settings.rounding, "rounded");
    assert.deepEqual(database.snapshot().settings.themeColors, settings.themeColors);
  } finally {
    database.close();
    rmSync(directory, { recursive: true });
  }
});
