import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { spawn } from "node:child_process";
import { AppDatabase } from "../src/db.js";

async function allocatePort() {
  return await new Promise((resolve, reject) => {
    const server = createNetServer();

    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();

      if (!address || typeof address === "string") {
        server.close(() => {
          reject(new Error("Failed to allocate a TCP port."));
        });
        return;
      }

      server.close(() => resolve(address.port));
    });
  });
}

async function canUseLocalTcp() {
  try {
    const port = await allocatePort();
    return Number.isInteger(port) && port > 0;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "EPERM") {
      return false;
    }

    throw error;
  }
}

async function waitForServer(child, port) {
  const timeoutAt = Date.now() + 10_000;
  let stderr = "";

  child.stderr?.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  while (Date.now() < timeoutAt) {
    if (child.exitCode != null) {
      throw new Error(`Server exited early with code ${child.exitCode}.\n${stderr}`);
    }

    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);

      if (response.ok) {
        return;
      }
    } catch {
      // Keep polling until the server is ready or times out.
    }

    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  throw new Error(`Server did not become ready in time.\n${stderr}`);
}

const hasLocalTcp = await canUseLocalTcp();

test(
  "server serves the frontend shell as HTML",
  {
    skip: hasLocalTcp ? false : "Local TCP sockets are unavailable in this environment."
  },
  async () => {
  const port = await allocatePort();
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "p2p-streamer-server-"));
  const child = spawn(process.execPath, ["src/server.js"], {
    cwd: path.resolve(import.meta.dirname, ".."),
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      DATA_DIR: dataDir
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  try {
    await waitForServer(child, port);

    const response = await fetch(`http://127.0.0.1:${port}/`);
    const html = await response.text();

    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
    assert.match(html, /<div id="root"><\/div>/);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
    rmSync(dataDir, { recursive: true, force: true });
  }
  }
);

test(
  "server exposes a VLC playlist for an existing session",
  {
    skip: hasLocalTcp ? false : "Local TCP sockets are unavailable in this environment."
  },
  async () => {
    const port = await allocatePort();
    const dataDir = mkdtempSync(path.join(os.tmpdir(), "p2p-streamer-server-"));
    const db = new AppDatabase(path.join(dataDir, "app.db"));

    db.createSession({
      id: "session-vlc",
      sourceType: "magnet",
      sourceValue: "magnet:?xt=urn:btih:example",
      name: "Example Movie"
    });

    const child = spawn(process.execPath, ["src/server.js"], {
      cwd: path.resolve(import.meta.dirname, ".."),
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(port),
        DATA_DIR: dataDir
      },
      stdio: ["ignore", "pipe", "pipe"]
    });

    try {
      await waitForServer(child, port);

      const response = await fetch(`http://127.0.0.1:${port}/api/vlc/session-vlc`);
      const body = await response.text();

      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", /^audio\/x-mpegurl/);
      assert.match(response.headers.get("content-disposition") ?? "", /Example_Movie\.m3u/);
      assert.match(body, /^#EXTM3U\nhttp:\/\/127\.0\.0\.1:\d+\/api\/hls\/session-vlc\/playlist\.m3u8\n$/);
    } finally {
      child.kill("SIGTERM");
      await new Promise((resolve) => child.once("exit", resolve));
      rmSync(dataDir, { recursive: true, force: true });
    }
  }
);

test(
  "server returns room state for a persisted room",
  {
    skip: hasLocalTcp ? false : "Local TCP sockets are unavailable in this environment."
  },
  async () => {
    const port = await allocatePort();
    const dataDir = mkdtempSync(path.join(os.tmpdir(), "p2p-streamer-server-"));
    const db = new AppDatabase(path.join(dataDir, "app.db"));

    db.createSession({
      id: "session-room",
      sourceType: "magnet",
      sourceValue: "magnet:?xt=urn:btih:room-example",
      name: "Room Example"
    });
    db.updateSession("session-room", {
      selectedFileIndex: 0,
      playbackMode: "transcode",
      files: [{ index: 0, name: "room-example.mkv", path: "room-example.mkv", isVideo: true }]
    });
    db.createRoom({
      roomId: "room-123",
      sessionId: "session-room",
      hostId: "host-xyz"
    });

    const child = spawn(process.execPath, ["src/server.js"], {
      cwd: path.resolve(import.meta.dirname, ".."),
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(port),
        DATA_DIR: dataDir
      },
      stdio: ["ignore", "pipe", "pipe"]
    });

    try {
      await waitForServer(child, port);

      const response = await fetch(`http://127.0.0.1:${port}/api/rooms/room-123`);
      const payload = await response.json();

      assert.equal(response.status, 200);
      assert.equal(payload.room.roomId, "room-123");
      assert.equal(payload.room.hostId, "host-xyz");
      assert.equal(payload.session.id, "session-room");
      assert.equal(payload.session.roomId, "room-123");
      assert.equal(
        payload.session.playlistUrl,
        `http://127.0.0.1:${port}/api/hls/session-room/playlist.m3u8`
      );
    } finally {
      child.kill("SIGTERM");
      await new Promise((resolve) => child.once("exit", resolve));
      rmSync(dataDir, { recursive: true, force: true });
    }
  }
);
