import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { AppDatabase } from "../src/db.js";

test("database creates and updates sessions", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "p2p-streamer-"));
  const dbPath = path.join(tempDir, "app.db");
  const db = new AppDatabase(dbPath);

  try {
    const created = db.createSession({
      id: "session-1",
      sourceType: "magnet",
      sourceValue: "magnet:?xt=urn:btih:example"
    });

    assert.equal(created.id, "session-1");
    assert.equal(created.status, "resolving");

    const updated = db.updateSession("session-1", {
      name: "Example",
      status: "buffering",
      files: [{ index: 0, name: "video.mp4" }],
      selectedFileIndex: 0
    });

    assert.equal(updated.name, "Example");
    assert.equal(updated.selectedFileIndex, 0);
    assert.equal(updated.files.length, 1);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
