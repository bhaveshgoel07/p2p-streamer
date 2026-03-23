import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

function nowIso() {
  return new Date().toISOString();
}

function parseSession(row) {
  if (!row) {
    return null;
  }

  return {
    id: row.id,
    infoHash: row.info_hash,
    sourceType: row.source_type,
    sourceValue: row.source_value,
    name: row.name,
    status: row.status,
    selectedFileIndex: row.selected_file_index,
    playbackMode: row.playback_mode,
    mimeType: row.mime_type,
    files: row.files_json ? JSON.parse(row.files_json) : [],
    progressSeconds: row.progress_seconds ?? 0,
    errorMessage: row.error_message,
    downloadedBytes: row.downloaded_bytes ?? 0,
    totalBytes: row.total_bytes ?? 0,
    downloadSpeed: row.download_speed ?? 0,
    uploadSpeed: row.upload_speed ?? 0,
    numPeers: row.num_peers ?? 0,
    progressRatio: row.progress_ratio ?? 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export class AppDatabase {
  constructor(filename) {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        info_hash TEXT,
        source_type TEXT NOT NULL,
        source_value TEXT NOT NULL,
        name TEXT,
        status TEXT NOT NULL,
        selected_file_index INTEGER,
        playback_mode TEXT,
        mime_type TEXT,
        files_json TEXT NOT NULL DEFAULT '[]',
        progress_seconds REAL NOT NULL DEFAULT 0,
        error_message TEXT,
        downloaded_bytes INTEGER NOT NULL DEFAULT 0,
        total_bytes INTEGER NOT NULL DEFAULT 0,
        download_speed INTEGER NOT NULL DEFAULT 0,
        upload_speed INTEGER NOT NULL DEFAULT 0,
        num_peers INTEGER NOT NULL DEFAULT 0,
        progress_ratio REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_updated_at
      ON sessions(updated_at DESC);
    `);

    this.insertStmt = this.db.prepare(`
      INSERT INTO sessions (
        id,
        info_hash,
        source_type,
        source_value,
        name,
        status,
        selected_file_index,
        playback_mode,
        mime_type,
        files_json,
        progress_seconds,
        error_message,
        downloaded_bytes,
        total_bytes,
        download_speed,
        upload_speed,
        num_peers,
        progress_ratio,
        created_at,
        updated_at
      ) VALUES (
        :id,
        :infoHash,
        :sourceType,
        :sourceValue,
        :name,
        :status,
        :selectedFileIndex,
        :playbackMode,
        :mimeType,
        :filesJson,
        :progressSeconds,
        :errorMessage,
        :downloadedBytes,
        :totalBytes,
        :downloadSpeed,
        :uploadSpeed,
        :numPeers,
        :progressRatio,
        :createdAt,
        :updatedAt
      )
    `);
  }

  createSession({ id, sourceType, sourceValue, name = null, status = "resolving" }) {
    const timestamp = nowIso();
    this.insertStmt.run({
      id,
      infoHash: null,
      sourceType,
      sourceValue,
      name,
      status,
      selectedFileIndex: null,
      playbackMode: null,
      mimeType: null,
      filesJson: "[]",
      progressSeconds: 0,
      errorMessage: null,
      downloadedBytes: 0,
      totalBytes: 0,
      downloadSpeed: 0,
      uploadSpeed: 0,
      numPeers: 0,
      progressRatio: 0,
      createdAt: timestamp,
      updatedAt: timestamp
    });

    return this.getSession(id);
  }

  listSessions() {
    const rows = this.db
      .prepare("SELECT * FROM sessions ORDER BY updated_at DESC, created_at DESC")
      .all();

    return rows.map(parseSession);
  }

  getSession(id) {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id);

    return parseSession(row);
  }

  updateSession(id, fields) {
    const entries = Object.entries(fields).filter(([, value]) => value !== undefined);

    if (entries.length === 0) {
      return this.getSession(id);
    }

    const columnMap = {
      infoHash: "info_hash",
      sourceType: "source_type",
      sourceValue: "source_value",
      name: "name",
      status: "status",
      selectedFileIndex: "selected_file_index",
      playbackMode: "playback_mode",
      mimeType: "mime_type",
      files: "files_json",
      progressSeconds: "progress_seconds",
      errorMessage: "error_message",
      downloadedBytes: "downloaded_bytes",
      totalBytes: "total_bytes",
      downloadSpeed: "download_speed",
      uploadSpeed: "upload_speed",
      numPeers: "num_peers",
      progressRatio: "progress_ratio"
    };

    const updateFields = entries.map(([key]) => columnMap[key]).filter(Boolean);
    const values = entries.map(([key, value]) => (key === "files" ? JSON.stringify(value) : value));

    const assignments = updateFields.map((column) => `${column} = ?`);
    assignments.push("updated_at = ?");
    values.push(nowIso());
    values.push(id);

    this.db.prepare(`UPDATE sessions SET ${assignments.join(", ")} WHERE id = ?`).run(...values);

    return this.getSession(id);
  }

  updateProgress(id, progressSeconds) {
    return this.updateSession(id, { progressSeconds });
  }
}
