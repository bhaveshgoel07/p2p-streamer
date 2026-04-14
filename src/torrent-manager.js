import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { promises as fsPromises } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import chokidar from "chokidar";
import WebTorrent from "webtorrent";
import {
  BOOTSTRAP_BYTES,
  DOWNLOADS_DIR,
  HLS_SEGMENT_SECONDS,
  STATUS_STREAMING_WINDOW_MS,
  TEMP_DIR,
  TORRENTS_DIR
} from "./config.js";
import { describeTorrentFile, guessMimeType, isDirectPlayable, pickDefaultVideo, selectSubtitleTracks, srtToVtt } from "./media.js";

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

async function emptyDirectory(targetPath) {
  await fsPromises.mkdir(targetPath, { recursive: true });
  const entries = await fsPromises.readdir(targetPath, { withFileTypes: true });

  await Promise.all(
    entries.map((entry) => fsPromises.rm(path.join(targetPath, entry.name), { recursive: true, force: true }))
  );
}

function formatFfmpegExit(code, signal) {
  if (signal) {
    return `ffmpeg exited from signal ${signal}`;
  }

  return `ffmpeg exited with code ${code}`;
}

export class TorrentManager {
  constructor({ db, blobContainerClient = null, cdnBaseUrl = "", containerName = "streams" }) {
    this.db = db;
    this.blobContainerClient = blobContainerClient;
    this.cdnBaseUrl = cdnBaseUrl.replace(/\/+$/, "");
    this.containerName = containerName;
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
    await fsPromises.mkdir(TEMP_DIR, { recursive: true });

    if (this.blobContainerClient) {
      await this.blobContainerClient.createIfNotExists();
    }
  }

  shutdown() {
    for (const runtime of this.runtimeSessions.values()) {
      if (runtime.hlsJob) {
        this.disposeHlsJob(runtime.hlsJob).catch((error) => {
          console.error("Failed to dispose HLS job:", error);
        });
      }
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
      subtitleTracks: selectSubtitleTracks(record.files ?? [], record.selectedFileIndex),
      hlsReady: Boolean(runtime?.hlsJob?.playlistUploadedAt),
      hlsState: record.selectedFileIndex == null ? "idle" : runtime?.hlsJob?.state ?? "pending"
    };

    if (!runtime?.torrent) {
      return snapshot;
    }

    const { torrent } = runtime;
    const streamIsActive = Date.now() - runtime.lastStreamAt < STATUS_STREAMING_WINDOW_MS;
    let status = snapshot.status;

    if (snapshot.errorMessage) {
      status = "error";
    } else if (runtime.hlsJob && !runtime.hlsJob.playlistUploadedAt) {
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
      progressRatio: torrent.progress,
      hlsReady: Boolean(runtime.hlsJob?.playlistUploadedAt),
      hlsState: snapshot.selectedFileIndex == null ? "idle" : runtime.hlsJob?.state ?? "pending"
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

     if (record.selectedFileIndex != null) {
      this.ensureHlsPipeline(id).catch((error) => {
        console.error(`Failed to prepare HLS pipeline for ${id}:`, error);
      });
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
      hlsJob: null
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
    const updated = this.db.updateSession(id, {
      selectedFileIndex: fileIndex,
      playbackMode,
      mimeType: "application/vnd.apple.mpegurl",
      status: "buffering",
      errorMessage: null
    });

    this.ensureHlsPipeline(id).catch((error) => {
      console.error(`Failed to prepare HLS pipeline for ${id}:`, error);
    });

    return updated;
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

  getPlaylistUrl(id, origin = "") {
    if (this.cdnBaseUrl) {
      return `${this.cdnBaseUrl}/${encodeURIComponent(this.containerName)}/${encodeURIComponent(id)}/playlist.m3u8`;
    }

    const baseOrigin = origin.replace(/\/+$/, "");
    return `${baseOrigin}/api/hls/${encodeURIComponent(id)}/playlist.m3u8`;
  }

  getLocalHlsPath(id, artifactName) {
    return path.join(TEMP_DIR, id, artifactName);
  }

  async ensureHlsPipeline(id) {
    const runtime = await this.waitForReady(id);
    const record = this.db.getSession(id);

    if (!record || record.selectedFileIndex == null) {
      return null;
    }

    const file = runtime.torrent?.files[record.selectedFileIndex];

    if (!file) {
      throw new Error("Selected file is unavailable.");
    }

    if (runtime.hlsJob && runtime.hlsJob.fileIndex === record.selectedFileIndex && !runtime.hlsJob.disposed) {
      return runtime.hlsJob;
    }

    if (runtime.hlsJob) {
      await this.disposeHlsJob(runtime.hlsJob);
    }

    const tempDir = path.join(TEMP_DIR, id);
    await emptyDirectory(tempDir);

    if (this.blobContainerClient) {
      await this.clearRemoteArtifacts(id);
    }

    const job = {
      sessionId: id,
      fileIndex: record.selectedFileIndex,
      tempDir,
      watcher: null,
      process: null,
      sourceStream: null,
      state: "preparing",
      playlistUploadedAt: null,
      pendingUploads: new Set(),
      mode: null,
      fallbackAttempted: false,
      disposed: false
    };

    runtime.hlsJob = job;
    await this.startArtifactWatcher(job);
    await this.startHlsJob(job, runtime, file, false);

    return job;
  }

  async startArtifactWatcher(job) {
    const onArtifact = (artifactPath) => {
      this.handleHlsArtifact(job, artifactPath).catch((error) => {
        console.error(`Failed to publish ${artifactPath}:`, error);
        job.state = "error";
        this.db.updateSession(job.sessionId, {
          status: "error",
          errorMessage: error instanceof Error ? error.message : String(error)
        });
      });
    };

    const watcher = chokidar.watch(job.tempDir, {
      ignoreInitial: false,
      awaitWriteFinish: {
        stabilityThreshold: 600,
        pollInterval: 100
      }
    });

    job.watcher = watcher;
    watcher.on("add", onArtifact);
    watcher.on("change", onArtifact);

    await new Promise((resolve, reject) => {
      watcher.once("ready", resolve);
      watcher.once("error", reject);
    });
  }

  async clearRemoteArtifacts(sessionId) {
    if (!this.blobContainerClient) {
      return;
    }

    const prefix = `${sessionId}/`;

    for await (const blob of this.blobContainerClient.listBlobsFlat({ prefix })) {
      await this.blobContainerClient.deleteBlob(blob.name).catch(() => {});
    }
  }

  async handleHlsArtifact(job, artifactPath) {
    if (job.disposed) {
      return;
    }

    const artifactName = path.basename(artifactPath);

    if (artifactName.endsWith(".tmp") || (!artifactName.endsWith(".ts") && artifactName !== "playlist.m3u8")) {
      return;
    }

    const runtime = this.runtimeSessions.get(job.sessionId);

    if (runtime) {
      runtime.lastStreamAt = Date.now();
    }

    if (!this.blobContainerClient) {
      if (artifactName === "playlist.m3u8") {
        job.playlistUploadedAt = Date.now();
        job.state = "ready";
      }
      return;
    }

    job.state = "uploading";
    const uploadPromise = this.blobContainerClient.getBlockBlobClient(`${job.sessionId}/${artifactName}`).uploadFile(artifactPath, {
      blobHTTPHeaders: {
        blobContentType: guessMimeType(artifactName)
      }
    });

    job.pendingUploads.add(uploadPromise);

    try {
      await uploadPromise;

      if (artifactName === "playlist.m3u8") {
        job.playlistUploadedAt = Date.now();
        job.state = "ready";
      } else {
        await fsPromises.unlink(artifactPath).catch(() => {});
      }
    } finally {
      job.pendingUploads.delete(uploadPromise);
    }
  }

  async startHlsJob(job, runtime, file, forceTranscode) {
    const { ffmpeg, sourceStream, mode } = this.createTranscodeStream(job.sessionId, {
      file,
      outputDir: job.tempDir,
      forceTranscode
    });

    runtime.lastStreamAt = Date.now();
    job.state = "processing";
    job.mode = mode;
    job.process = ffmpeg;
    job.sourceStream = sourceStream;

    const finalize = async (message) => {
      if (job.disposed || runtime.hlsJob !== job) {
        return;
      }

      if (!message) {
        if (job.playlistUploadedAt) {
          job.state = "ready";
        }
        return;
      }

      if (job.mode === "copy" && !job.fallbackAttempted) {
        job.fallbackAttempted = true;
        await emptyDirectory(job.tempDir);
        await this.clearRemoteArtifacts(job.sessionId);
        await this.startHlsJob(job, runtime, file, true);
        return;
      }

      job.state = "error";
      this.db.updateSession(job.sessionId, {
        status: "error",
        errorMessage: message
      });
    };

    ffmpeg.stderr.on("data", () => {
      runtime.lastStreamAt = Date.now();
    });

    ffmpeg.once("close", (code, signal) => {
      job.process = null;
      job.sourceStream = null;
      finalize(code === 0 ? null : formatFfmpegExit(code, signal)).catch((error) => {
        console.error(`Failed to finalize HLS job for ${job.sessionId}:`, error);
      });
    });

    ffmpeg.once("error", (error) => {
      job.process = null;
      job.sourceStream = null;
      finalize(error instanceof Error ? error.message : String(error)).catch((innerError) => {
        console.error(`Failed to finalize errored HLS job for ${job.sessionId}:`, innerError);
      });
    });
  }

  createTranscodeStream(id, { file, outputDir, forceTranscode = false }) {
    const playlistPath = path.join(outputDir, "playlist.m3u8");
    const segmentPath = path.join(outputDir, "segment_%05d.ts");
    const useCopyMode = file.playableDirect && !forceTranscode;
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
      "-sn"
    ];

    if (useCopyMode) {
      args.push("-c:v", "copy", "-c:a", "copy", "-bsf:v", "h264_mp4toannexb");
    } else {
      args.push(
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-pix_fmt",
        "yuv420p",
        "-force_key_frames",
        `expr:gte(t,n_forced*${HLS_SEGMENT_SECONDS})`,
        "-c:a",
        "aac",
        "-b:a",
        "160k"
      );
    }

    args.push(
      "-f",
      "hls",
      "-hls_time",
      String(HLS_SEGMENT_SECONDS),
      "-hls_list_size",
      "0",
      "-hls_flags",
      "independent_segments+temp_file",
      "-hls_segment_filename",
      segmentPath,
      playlistPath
    );

    const ffmpeg = spawn("ffmpeg", args, {
      stdio: ["pipe", "ignore", "pipe"]
    });
    const sourceStream = file.createReadStream();

    sourceStream.on("error", () => {
      ffmpeg.kill("SIGTERM");
    });

    ffmpeg.stdin.on("error", () => {
      sourceStream.destroy();
    });

    sourceStream.pipe(ffmpeg.stdin);

    return {
      id,
      mode: useCopyMode ? "copy" : "transcode",
      ffmpeg,
      sourceStream
    };
  }

  async disposeHlsJob(job) {
    job.disposed = true;
    job.sourceStream?.destroy();
    job.process?.kill("SIGTERM");
    await job.watcher?.close();
    await Promise.allSettled([...job.pendingUploads]);

    const runtime = this.runtimeSessions.get(job.sessionId);

    if (runtime?.hlsJob === job) {
      runtime.hlsJob = null;
    }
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
