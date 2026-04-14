import fs from "node:fs";
import { promises as fsPromises } from "node:fs";
import http from "node:http";
import path from "node:path";
import { URL } from "node:url";
import { BlobServiceClient } from "@azure/storage-blob";
import { WebPubSubServiceClient } from "@azure/web-pubsub";
import { nanoid } from "nanoid";
import {
  AZURE_CDN_BASE_URL,
  AZURE_STORAGE_CONNECTION_STRING,
  AZURE_STORAGE_CONTAINER,
  AZURE_WEB_PUBSUB_CONNECTION_STRING,
  AZURE_WEB_PUBSUB_HUB,
  DB_PATH,
  HOST,
  PORT,
  PUBLIC_DIR
} from "./config.js";
import { AppDatabase as Database } from "./db.js";
import { guessMimeType } from "./media.js";
import { TorrentManager } from "./torrent-manager.js";

const db = new Database(DB_PATH);
const blobContainerClient = AZURE_STORAGE_CONNECTION_STRING
  ? BlobServiceClient.fromConnectionString(AZURE_STORAGE_CONNECTION_STRING).getContainerClient(AZURE_STORAGE_CONTAINER)
  : null;
const webPubSubClient = AZURE_WEB_PUBSUB_CONNECTION_STRING
  ? new WebPubSubServiceClient(AZURE_WEB_PUBSUB_CONNECTION_STRING, AZURE_WEB_PUBSUB_HUB)
  : null;
const manager = new TorrentManager({
  db,
  blobContainerClient,
  cdnBaseUrl: AZURE_CDN_BASE_URL,
  containerName: AZURE_STORAGE_CONTAINER
});

function sendJson(response, statusCode, payload) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  response.end(JSON.stringify(payload));
}

function sendError(response, statusCode, message) {
  sendJson(response, statusCode, { error: message });
}

async function readRequestBody(request) {
  const chunks = [];

  for await (const chunk of request) {
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}

async function readJson(request) {
  const body = await readRequestBody(request);

  if (body.length === 0) {
    return {};
  }

  return JSON.parse(body.toString("utf8"));
}

function getSessionId(urlPathname, prefix) {
  return urlPathname.slice(prefix.length).split("/")[0];
}

function getRequestOrigin(request) {
  const forwardedProto = request.headers["x-forwarded-proto"];
  const protocol = Array.isArray(forwardedProto)
    ? forwardedProto[0]
    : forwardedProto?.split(",")[0]?.trim() || "http";

  return `${protocol}://${request.headers.host ?? `${HOST}:${PORT}`}`;
}

function buildSafeDownloadName(input, fallback) {
  const normalized = (input ?? fallback).replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "");

  return normalized || fallback;
}

async function getSessionForResponse(sessionId) {
  try {
    return await manager.getSession(sessionId);
  } catch (error) {
    console.error(`Failed to fully hydrate session ${sessionId}:`, error);
    return db.getSession(sessionId);
  }
}

function decorateSession(session, request) {
  if (!session) {
    return null;
  }

  const room = db.getRoomBySessionId(session.id);

  return {
    ...session,
    roomId: room?.roomId ?? null,
    playlistUrl:
      session.selectedFileIndex != null ? manager.getPlaylistUrl(session.id, getRequestOrigin(request)) : ""
  };
}

async function getRoomState(roomId, request) {
  const room = db.getRoom(roomId);

  if (!room) {
    return null;
  }

  const session = await getSessionForResponse(room.sessionId);

  return {
    room,
    session: decorateSession(session, request)
  };
}

function ensureRoomForSession(sessionId) {
  const existingRoom = db.getRoomBySessionId(sessionId);

  if (existingRoom) {
    return existingRoom;
  }

  return db.createRoom({
    roomId: nanoid(10),
    sessionId,
    hostId: nanoid(12)
  });
}

async function serveStatic(requestUrl, response) {
  const urlPath = requestUrl.pathname === "/" ? "/index.html" : requestUrl.pathname;
  const relativePath = path.normalize(urlPath).replace(/^[/\\]+/, "");
  const targetPath = path.resolve(PUBLIC_DIR, relativePath);

  if (!targetPath.startsWith(PUBLIC_DIR)) {
    sendError(response, 403, "Forbidden");
    return;
  }

  try {
    const stat = await fsPromises.stat(targetPath);

    if (!stat.isFile()) {
      sendError(response, 404, "Not found");
      return;
    }

    response.writeHead(200, {
      "Content-Type": guessMimeType(targetPath),
      "Cache-Control": targetPath.endsWith(".html") ? "no-store" : "public, max-age=300"
    });
    fs.createReadStream(targetPath).pipe(response);
  } catch {
    sendError(response, 404, "Not found");
  }
}

async function handleApi(request, response, requestUrl) {
  const { pathname } = requestUrl;

  if (request.method === "GET" && pathname === "/api/health") {
    sendJson(response, 200, { ok: true });
    return;
  }

  if (request.method === "GET" && pathname === "/api/torrents") {
    sendJson(response, 200, {
      sessions: manager.listSessions().map((session) => decorateSession(session, request))
    });
    return;
  }

  if (request.method === "POST" && pathname.endsWith("/select-file")) {
    const sessionId = getSessionId(pathname, "/api/torrents/");
    const payload = await readJson(request);

    if (!Number.isInteger(payload.fileIndex)) {
      sendError(response, 400, "A numeric fileIndex is required.");
      return;
    }

    await manager.selectFile(sessionId, payload.fileIndex);
    const session = await getSessionForResponse(sessionId);
    sendJson(response, 200, { session: decorateSession(session, request) });
    return;
  }

  if (request.method === "GET" && /^\/api\/torrents\/[^/]+$/.test(pathname)) {
    const sessionId = getSessionId(pathname, "/api/torrents/");
    const session = await getSessionForResponse(sessionId);

    if (!session) {
      sendError(response, 404, "Session not found.");
      return;
    }

    sendJson(response, 200, { session: decorateSession(session, request) });
    return;
  }

  if (request.method === "POST" && pathname === "/api/torrents/magnet") {
    const payload = await readJson(request);

    if (!payload.magnet || typeof payload.magnet !== "string") {
      sendError(response, 400, "A magnet URI is required.");
      return;
    }

    const session = await manager.addMagnet(payload.magnet.trim());
    const room = ensureRoomForSession(session.id);
    sendJson(response, 201, {
      room,
      session: decorateSession(manager.createSnapshot(session), request)
    });
    return;
  }

  if (request.method === "POST" && pathname === "/api/torrents/file") {
    const payload = await readRequestBody(request);
    const originalName = request.headers["x-file-name"]?.toString() ?? "upload.torrent";

    if (payload.length === 0) {
      sendError(response, 400, "Upload body was empty.");
      return;
    }

    const session = await manager.addTorrentBuffer(payload, originalName);
    const room = ensureRoomForSession(session.id);
    sendJson(response, 201, {
      room,
      session: decorateSession(manager.createSnapshot(session), request)
    });
    return;
  }

  if ((request.method === "PATCH" || request.method === "POST") && pathname.startsWith("/api/progress/")) {
    const sessionId = getSessionId(pathname, "/api/progress/");
    const payload = await readJson(request);
    const positionSeconds = Number(payload.positionSeconds ?? 0);

    if (!Number.isFinite(positionSeconds) || positionSeconds < 0) {
      sendError(response, 400, "positionSeconds must be a non-negative number.");
      return;
    }

    db.updateProgress(sessionId, positionSeconds);
    const session = await getSessionForResponse(sessionId);
    sendJson(response, 200, { session: decorateSession(session, request) });
    return;
  }

  if (request.method === "POST" && pathname === "/api/rooms") {
    const payload = await readJson(request);

    if (!payload.sessionId || typeof payload.sessionId !== "string") {
      sendError(response, 400, "A sessionId is required.");
      return;
    }

    const session = await getSessionForResponse(payload.sessionId);

    if (!session) {
      sendError(response, 404, "Session not found.");
      return;
    }

    const room = ensureRoomForSession(payload.sessionId);
    sendJson(response, 201, {
      room,
      session: decorateSession(session, request)
    });
    return;
  }

  if (request.method === "GET" && pathname.startsWith("/api/rooms/")) {
    const roomId = getSessionId(pathname, "/api/rooms/");
    const roomState = await getRoomState(roomId, request);

    if (!roomState) {
      sendError(response, 404, "Room not found.");
      return;
    }

    sendJson(response, 200, roomState);
    return;
  }

  if (request.method === "GET" && pathname.endsWith("/auth") && pathname.startsWith("/api/room/")) {
    const roomId = getSessionId(pathname, "/api/room/");
    const room = db.getRoom(roomId);

    if (!room) {
      sendError(response, 404, "Room not found.");
      return;
    }

    if (!webPubSubClient) {
      sendError(response, 503, "Azure Web PubSub is not configured.");
      return;
    }

    const userId = requestUrl.searchParams.get("userId")?.trim() || nanoid(12);
    const token = await webPubSubClient.getClientAccessToken({
      userId,
      roles: [`webpubsub.joinLeaveGroup.${roomId}`, `webpubsub.sendToGroup.${roomId}`]
    });

    sendJson(response, 200, {
      roomId,
      hostId: room.hostId,
      hub: AZURE_WEB_PUBSUB_HUB,
      userId,
      url: token.url
    });
    return;
  }

  if (request.method === "GET" && pathname.startsWith("/api/vlc/")) {
    const sessionId = getSessionId(pathname, "/api/vlc/");
    const session = db.getSession(sessionId);

    if (!session) {
      sendError(response, 404, "Session not found.");
      return;
    }

    const streamUrl = manager.getPlaylistUrl(sessionId, getRequestOrigin(request));
    const playlistName = `${buildSafeDownloadName(session.name || session.infoHash, sessionId)}.m3u`;

    response.writeHead(200, {
      "Content-Type": "audio/x-mpegurl; charset=utf-8",
      "Content-Disposition": `attachment; filename="${playlistName}"`,
      "Cache-Control": "no-store"
    });
    response.end(`#EXTM3U\n${streamUrl}\n`);
    return;
  }

  if (request.method === "GET" && pathname.startsWith("/api/stream/")) {
    const sessionId = getSessionId(pathname, "/api/stream/");
    const session = db.getSession(sessionId);

    if (!session) {
      sendError(response, 404, "Session not found.");
      return;
    }

    response.writeHead(302, {
      Location: manager.getPlaylistUrl(sessionId, getRequestOrigin(request)),
      "Cache-Control": "no-store"
    });
    response.end();
    return;
  }

  if (request.method === "GET" && pathname.startsWith("/api/hls/")) {
    const [, , , sessionId, artifactRaw] = pathname.split("/");

    if (!sessionId || !artifactRaw) {
      sendError(response, 404, "Not found");
      return;
    }

    const artifactName = path.basename(decodeURIComponent(artifactRaw));
    const targetPath = manager.getLocalHlsPath(sessionId, artifactName);
    const expectedRoot = path.resolve(path.dirname(manager.getLocalHlsPath(sessionId, "playlist.m3u8")));
    const resolvedTarget = path.resolve(targetPath);

    if (!resolvedTarget.startsWith(expectedRoot)) {
      sendError(response, 403, "Forbidden");
      return;
    }

    try {
      const stat = await fsPromises.stat(resolvedTarget);

      if (!stat.isFile()) {
        sendError(response, 404, "Not found");
        return;
      }

      response.writeHead(200, {
        "Content-Type": guessMimeType(artifactName),
        "Content-Length": stat.size,
        "Cache-Control": artifactName.endsWith(".m3u8") ? "no-store" : "public, max-age=300"
      });
      fs.createReadStream(resolvedTarget).pipe(response);
    } catch {
      sendError(response, 404, "Not found");
    }
    return;
  }

  if (request.method === "GET" && pathname.startsWith("/api/subtitles/")) {
    const [, , , sessionId, fileIndexText] = pathname.split("/");
    const fileIndex = Number(fileIndexText);

    if (!Number.isInteger(fileIndex)) {
      sendError(response, 400, "Subtitle index must be numeric.");
      return;
    }

    const subtitleText = await manager.readSubtitle(sessionId, fileIndex);
    response.writeHead(200, {
      "Content-Type": "text/vtt; charset=utf-8",
      "Cache-Control": "no-store"
    });
    response.end(subtitleText);
    return;
  }

  sendError(response, 404, "Not found");
}

const server = http.createServer(async (request, response) => {
  try {
    const requestUrl = new URL(request.url ?? "/", `http://${request.headers.host ?? `${HOST}:${PORT}`}`);

    if (requestUrl.pathname.startsWith("/api/")) {
      await handleApi(request, response, requestUrl);
      return;
    }

    await serveStatic(requestUrl, response);
  } catch (error) {
    console.error(error);
    sendError(response, 500, error instanceof Error ? error.message : "Internal server error.");
  }
});

await manager.init();

server.listen(PORT, HOST, () => {
  console.log(`P2P Streamer listening on http://${HOST}:${PORT}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    manager.shutdown();
    server.close(() => {
      process.exit(0);
    });
  });
}
