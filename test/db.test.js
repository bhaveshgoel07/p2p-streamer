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

test("database creates rooms and can link them to sessions", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "p2p-streamer-"));
  const dbPath = path.join(tempDir, "app.db");
  const db = new AppDatabase(dbPath);

  try {
    db.createSession({
      id: "session-1",
      sourceType: "magnet",
      sourceValue: "magnet:?xt=urn:btih:example-1"
    });
    db.createSession({
      id: "session-2",
      sourceType: "magnet",
      sourceValue: "magnet:?xt=urn:btih:example-2"
    });

    const room = db.createRoom({
      roomId: "room-1",
      sessionId: "session-1",
      hostId: "host-1"
    });

    assert.equal(room.roomId, "room-1");
    assert.equal(room.sessionId, "session-1");
    assert.equal(db.getRoomBySessionId("session-1")?.roomId, "room-1");

    const relinked = db.linkRoomSession("room-1", "session-2");
    assert.equal(relinked.sessionId, "session-2");
    assert.equal(db.getRoom("room-1")?.sessionId, "session-2");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
