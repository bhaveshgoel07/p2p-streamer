import fs from "node:fs";
import { promises as fsPromises } from "node:fs";
import http from "node:http";
import path from "node:path";
import { URL } from "node:url";
import { DB_PATH, HOST, PORT, PUBLIC_DIR } from "./config.js";
import { AppDatabase as Database } from "./db.js";
import { guessMimeType } from "./media.js";
import { TorrentManager } from "./torrent-manager.js";

const db = new Database(DB_PATH);
const manager = new TorrentManager({ db });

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
    sendJson(response, 200, { sessions: manager.listSessions() });
    return;
  }

  if (request.method === "GET" && pathname.startsWith("/api/torrents/")) {
    const sessionId = getSessionId(pathname, "/api/torrents/");
    const session = await manager.getSession(sessionId);

    if (!session) {
      sendError(response, 404, "Session not found.");
      return;
    }

    sendJson(response, 200, { session });
    return;
  }

  if (request.method === "POST" && pathname === "/api/torrents/magnet") {
    const payload = await readJson(request);

    if (!payload.magnet || typeof payload.magnet !== "string") {
      sendError(response, 400, "A magnet URI is required.");
      return;
    }

    const session = await manager.addMagnet(payload.magnet.trim());
    sendJson(response, 201, { session: manager.createSnapshot(session) });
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
    sendJson(response, 201, { session: manager.createSnapshot(session) });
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
    const session = await manager.getSession(sessionId);
    sendJson(response, 200, { session });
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
    const session = await manager.getSession(sessionId);
    sendJson(response, 200, { session });
    return;
  }

  if (request.method === "GET" && pathname.startsWith("/api/vlc/")) {
    const sessionId = getSessionId(pathname, "/api/vlc/");
    const session = db.getSession(sessionId);

    if (!session) {
      sendError(response, 404, "Session not found.");
      return;
    }

    const streamUrl = `${getRequestOrigin(request)}/api/stream/${encodeURIComponent(sessionId)}?v=${encodeURIComponent(session.updatedAt ?? "")}`;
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

    if (session.playbackMode === "transcode") {
      const transcoded = await manager.createTranscodeStream(sessionId);

      response.writeHead(200, {
        "Content-Type": transcoded.mimeType,
        "Cache-Control": "no-store"
      });

      transcoded.stream.pipe(response);
      response.on("close", transcoded.dispose);
      return;
    }

    const direct = await manager.createDirectStream(sessionId, request.headers.range);
    const { start, end } = direct.range;

    const headers = {
      "Accept-Ranges": "bytes",
      "Content-Length": end - start + 1,
      "Content-Type": direct.mimeType,
      "Cache-Control": "no-store"
    };

    if (request.headers.range) {
      headers["Content-Range"] = `bytes ${start}-${end}/${direct.length}`;
    }

    response.writeHead(request.headers.range ? 206 : 200, headers);

    direct.stream.pipe(response);
    response.on("close", () => {
      direct.stream.destroy();
    });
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
