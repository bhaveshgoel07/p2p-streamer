import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { promises as fsPromises } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import WebTorrent from "webtorrent";
import { BOOTSTRAP_BYTES, DOWNLOADS_DIR, STATUS_STREAMING_WINDOW_MS, TORRENTS_DIR } from "./config.js";
import {
  describeTorrentFile,
  guessMimeType,
  isDirectPlayable,
  parseRange,
  pickDefaultVideo,
  selectSubtitleTracks,
  srtToVtt
} from "./media.js";

async function fileExists(targetPath) {
  try {
    await fsPromises.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function withResolvers() {
  return Promise.withResolvers();
}

export class TorrentManager {
  constructor({ db }) {
    this.db = db;
    this.client = new WebTorrent({
      natUpnp: false,
      natPmp: false,
      lsd: false
    });
    this.runtimeSessions = new Map();
    this.client.on("error", (error) => {
      console.error("WebTorrent client error:", error);
    });
  }

  async init() {
    await fsPromises.mkdir(TORRENTS_DIR, { recursive: true });
    await fsPromises.mkdir(DOWNLOADS_DIR, { recursive: true });
  }

  shutdown() {
    for (const runtime of this.runtimeSessions.values()) {
      runtime.transcodeProcess?.kill("SIGTERM");
    }

    this.client.destroy();
  }

  createSnapshot(record, runtime = null) {
    if (!record) {
      return null;
    }

    const snapshot = {
      ...record,
      files: record.files ?? [],
      subtitleTracks: selectSubtitleTracks(record.files ?? [], record.selectedFileIndex)
    };

    if (!runtime?.torrent) {
      return snapshot;
    }

    const { torrent } = runtime;
    const streamIsActive = Date.now() - runtime.lastStreamAt < STATUS_STREAMING_WINDOW_MS;
    let status = snapshot.status;

    if (snapshot.errorMessage) {
      status = "error";
    } else if (runtime.transcodeProcess) {
      status = "transcoding";
    } else if (torrent.done) {
      status = "completed";
    } else if (torrent.ready && snapshot.selectedFileIndex == null) {
      status = "selecting_file";
    } else if (torrent.numPeers === 0 && !torrent.done) {
      status = "stalled";
    } else if (streamIsActive) {
      status = "streaming";
    } else if (snapshot.selectedFileIndex != null) {
      status = "buffering";
    }

    return {
      ...snapshot,
      infoHash: torrent.infoHash ?? snapshot.infoHash,
      name: torrent.name ?? snapshot.name,
      status,
      downloadedBytes: torrent.downloaded,
      totalBytes: torrent.length ?? snapshot.totalBytes,
      downloadSpeed: torrent.downloadSpeed,
      uploadSpeed: torrent.uploadSpeed,
      numPeers: torrent.numPeers,
      progressRatio: torrent.progress
    };
  }

  listSessions() {
    return this.db.listSessions().map((record) => this.createSnapshot(record, this.runtimeSessions.get(record.id)));
  }

  async getSession(id) {
    await this.activateSession(id);
    const record = this.db.getSession(id);

    if (!record) {
      return null;
    }

    return this.createSnapshot(record, this.runtimeSessions.get(id));
  }

  async addMagnet(magnetUri) {
    const id = randomUUID();
    const record = this.db.createSession({
      id,
      sourceType: "magnet",
      sourceValue: magnetUri,
      status: "resolving"
    });

    this.activateSession(id).catch((error) => {
      console.error("Failed to start magnet session:", error);
    });

    return record;
  }

  async addTorrentBuffer(buffer, originalName = "upload.torrent") {
    const id = randomUUID();
    const targetPath = path.join(TORRENTS_DIR, `${id}.torrent`);
    await fsPromises.writeFile(targetPath, buffer);

    const record = this.db.createSession({
      id,
      sourceType: "torrent-file",
      sourceValue: targetPath,
      name: originalName,
      status: "resolving"
    });

    this.activateSession(id).catch((error) => {
      console.error("Failed to start uploaded torrent session:", error);
    });

    return record;
  }

  async activateSession(id) {
    const existing = this.runtimeSessions.get(id);

    if (existing) {
      return existing.attachPromise;
    }

    const record = this.db.getSession(id);

    if (!record) {
      throw new Error("Session not found.");
    }

    const readyDeferred = withResolvers();
    const runtime = {
      id,
      torrent: null,
      attachPromise: readyDeferred.promise,
      readyDeferred,
      lastStreamAt: 0,
      transcodeProcess: null
    };

    this.runtimeSessions.set(id, runtime);

    try {
      const source = await this.resolveSource(record);
      const downloadPath = path.join(DOWNLOADS_DIR, id);

      await fsPromises.mkdir(downloadPath, { recursive: true });

      const torrent = this.client.add(source, {
        path: downloadPath
      });

      runtime.torrent = torrent;

      torrent.on("error", (error) => {
        const message = error instanceof Error ? error.message : String(error);
        this.db.updateSession(id, {
          status: "error",
          errorMessage: message
        });
        readyDeferred.reject(error);
      });

      torrent.on("metadata", () => {
        const metadata = {
          infoHash: torrent.infoHash,
          name: torrent.name
        };

        this.db.updateSession(id, metadata);
      });

      torrent.on("done", () => {
        this.db.updateSession(id, {
          status: "completed",
          progressRatio: 1,
          downloadedBytes: torrent.downloaded,
          totalBytes: torrent.length ?? 0,
          downloadSpeed: torrent.downloadSpeed,
          uploadSpeed: torrent.uploadSpeed,
          numPeers: torrent.numPeers
        });
      });

      torrent.once("ready", () => {
        const files = torrent.files.map(describeTorrentFile);
        const preferred = files.find((file) => file.index === record.selectedFileIndex) ?? pickDefaultVideo(files);
        const baseStatus = preferred ? "buffering" : "selecting_file";

        if (torrent.pieces.length > 0) {
          torrent.deselect(0, torrent.pieces.length - 1);
        }

        this.db.updateSession(id, {
          infoHash: torrent.infoHash,
          name: torrent.name,
          files,
          status: baseStatus,
          totalBytes: torrent.length ?? 0,
          progressRatio: torrent.progress
        });

        if (preferred) {
          this.selectFile(id, preferred.index).catch((error) => {
            console.error("Failed to auto-select file:", error);
          });
        }

        readyDeferred.resolve(runtime);
      });

      return readyDeferred.promise;
    } catch (error) {
      this.runtimeSessions.delete(id);
      this.db.updateSession(id, {
        status: "error",
        errorMessage: error instanceof Error ? error.message : String(error)
      });
      throw error;
    }
  }

  async resolveSource(record) {
    if (record.sourceType === "magnet") {
      return record.sourceValue;
    }

    if (record.sourceType === "torrent-file") {
      const exists = await fileExists(record.sourceValue);

      if (!exists) {
        throw new Error("Stored .torrent file is missing.");
      }

      return record.sourceValue;
    }

    throw new Error(`Unsupported source type: ${record.sourceType}`);
  }

  async waitForReady(id) {
    const runtime = this.runtimeSessions.get(id);

    if (!runtime) {
      await this.activateSession(id);
      return this.waitForReady(id);
    }

    await runtime.attachPromise;

    return runtime;
  }

  async selectFile(id, fileIndex) {
    const runtime = await this.waitForReady(id);
    const record = this.db.getSession(id);
    const torrent = runtime.torrent;

    if (!torrent) {
      throw new Error("Torrent has not been attached.");
    }

    const file = torrent.files[fileIndex];

    if (!file) {
      throw new Error("Selected file does not exist.");
    }

    if (torrent.pieces.length > 0) {
      torrent.deselect(0, torrent.pieces.length - 1);
    }

    const fileStartPiece = Math.floor(file.offset / torrent.pieceLength);
    const fileEndPiece = Math.floor((file.offset + file.length - 1) / torrent.pieceLength);

    torrent.select(fileStartPiece, fileEndPiece, 0);

    const bootstrapEndByte = Math.min(file.length - 1, BOOTSTRAP_BYTES - 1);
    this.boostRange(id, 0, bootstrapEndByte);

    const files = record.files ?? [];

    for (const subtitle of selectSubtitleTracks(files, fileIndex)) {
      const subtitleFile = torrent.files[subtitle.index];

      if (!subtitleFile) {
        continue;
      }

      const subtitleStartPiece = Math.floor(subtitleFile.offset / torrent.pieceLength);
      const subtitleEndPiece = Math.floor((subtitleFile.offset + subtitleFile.length - 1) / torrent.pieceLength);
      torrent.select(subtitleStartPiece, subtitleEndPiece, 1);
    }

    const playbackMode = isDirectPlayable(file.name) ? "direct" : "transcode";

    return this.db.updateSession(id, {
      selectedFileIndex: fileIndex,
      playbackMode,
      mimeType: playbackMode === "direct" ? guessMimeType(file.name) : "video/mp4",
      status: "buffering",
      errorMessage: null
    });
  }

  async getSelectedMedia(id) {
    const runtime = await this.waitForReady(id);
    const record = this.db.getSession(id);

    if (record.selectedFileIndex == null) {
      throw new Error("No video file selected for this session.");
    }

    const file = runtime.torrent?.files[record.selectedFileIndex];

    if (!file) {
      throw new Error("Selected file is unavailable.");
    }

    return {
      record,
      runtime,
      file
    };
  }

  boostRange(id, start, end) {
    const runtime = this.runtimeSessions.get(id);
    const record = this.db.getSession(id);

    if (!runtime?.torrent || record?.selectedFileIndex == null) {
      return;
    }

    const file = runtime.torrent.files[record.selectedFileIndex];

    if (!file) {
      return;
    }

    const absoluteStart = file.offset + start;
    const absoluteEnd = file.offset + end;
    const pieceStart = Math.floor(absoluteStart / runtime.torrent.pieceLength);
    const pieceEnd = Math.floor(absoluteEnd / runtime.torrent.pieceLength);

    runtime.torrent.select(pieceStart, pieceEnd, 1);
    runtime.torrent.critical(pieceStart, pieceEnd);
  }

  async createDirectStream(id, rangeHeader) {
    const { record, runtime, file } = await this.getSelectedMedia(id);
    const range = parseRange(rangeHeader, file.length);

    if (!range) {
      throw new Error("Invalid range header.");
    }

    this.boostRange(id, range.start, range.end);
    runtime.lastStreamAt = Date.now();

    return {
      mode: "direct",
      mimeType: record.mimeType || guessMimeType(file.name),
      length: file.length,
      stream: file.createReadStream({
        start: range.start,
        end: range.end
      }),
      range
    };
  }

  async createTranscodeStream(id) {
    const { runtime, file } = await this.getSelectedMedia(id);

    runtime.lastStreamAt = Date.now();
    runtime.transcodeProcess?.kill("SIGTERM");

    const sourceStream = file.createReadStream();
    const args = [
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      "pipe:0",
      "-map",
      "0:v:0",
      "-map",
      "0:a:0?",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-movflags",
      "frag_keyframe+empty_moov+faststart",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "160k",
      "-f",
      "mp4",
      "pipe:1"
    ];

    const ffmpeg = spawn("ffmpeg", args, {
      stdio: ["pipe", "pipe", "pipe"]
    });

    runtime.transcodeProcess = ffmpeg;
    sourceStream.pipe(ffmpeg.stdin);

    ffmpeg.once("close", () => {
      runtime.transcodeProcess = null;
    });

    ffmpeg.once("error", () => {
      runtime.transcodeProcess = null;
    });

    ffmpeg.stderr.on("data", () => {
      runtime.lastStreamAt = Date.now();
    });

    return {
      mode: "transcode",
      mimeType: "video/mp4",
      stream: ffmpeg.stdout,
      dispose: () => {
        sourceStream.destroy();
        ffmpeg.kill("SIGTERM");
      }
    };
  }

  async readSubtitle(id, fileIndex) {
    const runtime = await this.waitForReady(id);
    const file = runtime.torrent?.files[fileIndex];

    if (!file) {
      throw new Error("Subtitle file does not exist.");
    }

    const chunks = [];

    await new Promise((resolve, reject) => {
      const stream = file.createReadStream();
      stream.on("data", (chunk) => chunks.push(chunk));
      stream.on("end", resolve);
      stream.on("error", reject);
    });

    const text = Buffer.concat(chunks).toString("utf8");

    if (file.name.toLowerCase().endsWith(".srt")) {
      return srtToVtt(text);
    }

    return text;
  }
}
