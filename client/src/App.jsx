import { startTransition, useEffect, useEffectEvent, useRef, useState } from "react";

const SESSION_POLL_MS = 3_000;
const ACTIVE_SESSION_POLL_MS = 2_500;
const PROGRESS_THROTTLE_MS = 5_000;

function readHashSessionId() {
  if (typeof window === "undefined") {
    return null;
  }

  const match = /^#session\/([^/]+)$/.exec(window.location.hash);

  return match ? decodeURIComponent(match[1]) : null;
}

function writeHashSessionId(sessionId) {
  const nextHash = sessionId ? `#session/${encodeURIComponent(sessionId)}` : "";
  const nextUrl = `${window.location.pathname}${window.location.search}${nextHash}`;

  window.history.replaceState(null, "", nextUrl);
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    headers: {
      "Cache-Control": "no-store",
      ...(options.headers ?? {})
    },
    ...options
  });

  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    const error = new Error(payload.error ?? `Request failed with status ${response.status}`);
    error.status = response.status;
    throw error;
  }

  return payload;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }

  const units = ["B", "KB", "MB", "GB", "TB"];
  const power = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** power;

  return `${value.toFixed(value >= 10 || power === 0 ? 0 : 1)} ${units[power]}`;
}

function formatRate(bytesPerSecond) {
  return `${formatBytes(bytesPerSecond)}/s`;
}

function formatPercent(ratio) {
  return `${Math.round((ratio ?? 0) * 100)}%`;
}

function formatSeconds(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return "0:00";
  }

  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remaining = total % 60;

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(remaining).padStart(2, "0")}`;
  }

  return `${minutes}:${String(remaining).padStart(2, "0")}`;
}

function formatPlaybackMode(session) {
  if (!session?.playbackMode) {
    return "Waiting for a playable file selection.";
  }

  if (session.playbackMode === "transcode") {
    return "Transcode mode keeps playback moving when the browser cannot read the original container. If the browser still struggles, open the VLC playlist instead of trying to embed VLC in the page.";
  }

  return "Direct mode streams byte ranges from the torrent-backed file for better seeking support.";
}

function SessionCard({ session, isActive, onOpen }) {
  return (
    <button
      type="button"
      className={`session-card ${isActive ? "active" : ""}`}
      onClick={() => onOpen(session.id)}
    >
      <div className="session-card-head">
        <span className={`status-pill tone-${session.status}`}>{session.status.replace(/_/g, " ")}</span>
        <span className="session-card-peers">{session.numPeers ?? 0} peers</span>
      </div>
      <h3>{session.name || session.infoHash || "Resolving torrent metadata"}</h3>
      <div className="session-card-stats">
        <span>{formatPercent(session.progressRatio)}</span>
        <span>
          {formatBytes(session.downloadedBytes)} / {formatBytes(session.totalBytes)}
        </span>
      </div>
      <div className="session-card-stats subtle">
        <span>Down {formatRate(session.downloadSpeed)}</span>
        <span>Up {formatRate(session.uploadSpeed)}</span>
      </div>
    </button>
  );
}

function EmptyLibrary() {
  return (
    <div className="empty-card">
      <p className="eyebrow">No sessions</p>
      <h3>Upload a torrent or paste a magnet link.</h3>
      <p>The backend will resolve metadata, pick the main video automatically, and keep progress locally.</p>
    </div>
  );
}

function EmptyPlayer() {
  return (
    <div className="empty-card empty-card-wide">
      <p className="eyebrow">Playback</p>
      <h2>Select a session to inspect files and start streaming.</h2>
      <p>Once metadata resolves, the player will switch between direct playback and transcoding automatically.</p>
    </div>
  );
}

export default function App() {
  const videoRef = useRef(null);
  const progressTimerRef = useRef(null);
  const lastProgressSentAtRef = useRef(0);
  const restoredProgressKeyRef = useRef("");
  const refreshInFlightRef = useRef(false);

  const [magnet, setMagnet] = useState("");
  const [sessions, setSessions] = useState([]);
  const [activeSessionId, setActiveSessionId] = useState(() => readHashSessionId());
  const [activeSession, setActiveSession] = useState(null);
  const [banner, setBanner] = useState(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isSubmittingMagnet, setIsSubmittingMagnet] = useState(false);
  const [isUploadingTorrent, setIsUploadingTorrent] = useState(false);
  const [pendingFileIndex, setPendingFileIndex] = useState(null);

  const selectedFile =
    activeSession?.files?.find((file) => file.index === activeSession.selectedFileIndex) ?? null;
  const videoFiles = (activeSession?.files ?? []).filter((file) => file.isVideo);
  const subtitleTracks = activeSession?.subtitleTracks ?? [];
  const streamSource =
    activeSession && selectedFile ? `/api/stream/${activeSession.id}?v=${encodeURIComponent(activeSession.updatedAt ?? "")}` : "";
  const vlcPlaylistSource =
    activeSession && selectedFile ? `/api/vlc/${activeSession.id}?v=${encodeURIComponent(activeSession.updatedAt ?? "")}` : "";

  const refreshAll = useEffectEvent(async ({ silent = false } = {}) => {
    if (refreshInFlightRef.current) {
      return;
    }

    refreshInFlightRef.current = true;

    if (!silent) {
      setIsRefreshing(true);
    }

    const routeSessionId = readHashSessionId() ?? activeSessionId;

    try {
      const [sessionsPayload, activePayload] = await Promise.all([
        requestJson("/api/torrents"),
        routeSessionId
          ? requestJson(`/api/torrents/${routeSessionId}`).catch((error) => {
              if (error.status === 404) {
                return { missing: true, session: null };
              }

              throw error;
            })
          : Promise.resolve({ session: null })
      ]);

      if (activePayload.missing) {
        writeHashSessionId(null);
      }

      startTransition(() => {
        setSessions(sessionsPayload.sessions ?? []);
        setActiveSessionId(activePayload.missing ? null : routeSessionId);
        setActiveSession(activePayload.session ?? null);
      });

      if (activePayload.missing) {
        setBanner({
          kind: "info",
          message: "The active session is gone. Pick another torrent from the library."
        });
      }
    } catch (error) {
      setBanner({ kind: "error", message: error.message });
    } finally {
      refreshInFlightRef.current = false;

      if (!silent) {
        setIsRefreshing(false);
      }
    }
  });

  const saveProgressNow = useEffectEvent(async () => {
    const video = videoRef.current;

    if (!activeSessionId || !video || !Number.isFinite(video.currentTime)) {
      return;
    }

    const now = Date.now();

    if (now - lastProgressSentAtRef.current < PROGRESS_THROTTLE_MS) {
      return;
    }

    lastProgressSentAtRef.current = now;

    try {
      await requestJson(`/api/progress/${activeSessionId}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ positionSeconds: video.currentTime })
      });
    } catch (error) {
      console.error(error);
    }
  });

  const queueProgressSave = useEffectEvent(() => {
    window.clearTimeout(progressTimerRef.current);
    progressTimerRef.current = window.setTimeout(() => {
      saveProgressNow();
    }, 1_200);
  });

  useEffect(() => {
    refreshAll();
  }, [activeSessionId]);

  useEffect(() => {
    const interval = window.setInterval(() => {
      refreshAll({ silent: true });
    }, activeSessionId ? ACTIVE_SESSION_POLL_MS : SESSION_POLL_MS);

    return () => {
      window.clearInterval(interval);
    };
  }, [activeSessionId]);

  useEffect(() => {
    const handleHashChange = () => {
      setActiveSessionId(readHashSessionId());
    };

    window.addEventListener("hashchange", handleHashChange);

    return () => {
      window.removeEventListener("hashchange", handleHashChange);
    };
  }, []);

  useEffect(() => {
    return () => {
      window.clearTimeout(progressTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const handleBeforeUnload = () => {
      const video = videoRef.current;

      if (!activeSessionId || !video || !Number.isFinite(video.currentTime)) {
        return;
      }

      navigator.sendBeacon(
        `/api/progress/${activeSessionId}`,
        new Blob([JSON.stringify({ positionSeconds: video.currentTime })], {
          type: "application/json"
        })
      );
    };

    window.addEventListener("beforeunload", handleBeforeUnload);

    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
    };
  }, [activeSessionId]);

  async function handleMagnetSubmit(event) {
    event.preventDefault();
    const trimmed = magnet.trim();

    if (!trimmed) {
      setBanner({ kind: "error", message: "Paste a magnet URI before submitting." });
      return;
    }

    setIsSubmittingMagnet(true);

    try {
      const payload = await requestJson("/api/torrents/magnet", {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ magnet: trimmed })
      });

      setMagnet("");
      writeHashSessionId(payload.session.id);
      setActiveSessionId(payload.session.id);
      setBanner({
        kind: "success",
        message: "Magnet added. Metadata is resolving and the main video will be selected automatically."
      });
      await refreshAll({ silent: true });
    } catch (error) {
      setBanner({ kind: "error", message: error.message });
    } finally {
      setIsSubmittingMagnet(false);
    }
  }

  async function handleTorrentUpload(event) {
    const file = event.target.files?.[0];

    if (!file) {
      return;
    }

    setIsUploadingTorrent(true);

    try {
      const buffer = await file.arrayBuffer();
      const payload = await requestJson("/api/torrents/file", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-bittorrent",
          "X-File-Name": file.name
        },
        body: buffer
      });

      writeHashSessionId(payload.session.id);
      setActiveSessionId(payload.session.id);
      setBanner({
        kind: "success",
        message: `${file.name} uploaded. Waiting for torrent metadata so playback can start.`
      });
      await refreshAll({ silent: true });
    } catch (error) {
      setBanner({ kind: "error", message: error.message });
    } finally {
      event.target.value = "";
      setIsUploadingTorrent(false);
    }
  }

  async function handleSelectFile(fileIndex) {
    if (!activeSession?.id) {
      return;
    }

    setPendingFileIndex(fileIndex);

    try {
      await requestJson(`/api/torrents/${activeSession.id}/select-file`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ fileIndex })
      });

      setBanner({
        kind: "success",
        message: "Playback target updated. The backend is prioritizing early pieces for the selected file."
      });
      await refreshAll({ silent: true });
    } catch (error) {
      setBanner({ kind: "error", message: error.message });
    } finally {
      setPendingFileIndex(null);
    }
  }

  async function handlePlay() {
    const video = videoRef.current;

    if (!video || !streamSource) {
      setBanner({ kind: "error", message: "Choose a video file before starting playback." });
      return;
    }

    try {
      await video.play();
      setBanner(null);
    } catch {
      setBanner({
        kind: "info",
        message: "Autoplay was blocked by the browser. Use the built-in video controls to continue."
      });
    }
  }

  function handleOpenSession(sessionId) {
    writeHashSessionId(sessionId);
    setActiveSessionId(sessionId);
  }

  function handleClearBanner() {
    setBanner(null);
  }

  function handleLoadedMetadata() {
    if (!activeSession || activeSession.progressSeconds <= 0 || activeSession.playbackMode !== "direct") {
      return;
    }

    const restoreKey = `${activeSession.id}:${activeSession.progressSeconds}:${streamSource}`;

    if (restoredProgressKeyRef.current === restoreKey || !videoRef.current) {
      return;
    }

    videoRef.current.currentTime = activeSession.progressSeconds;
    restoredProgressKeyRef.current = restoreKey;
  }

  return (
    <main className="app-shell">
      <div className="ambient ambient-one" />
      <div className="ambient ambient-two" />

      <section className="hero">
        <div className="hero-copy">
          <p className="eyebrow">Local-first torrent streaming</p>
          <h1>Resolve a torrent, pick the right file, and start watching without waiting for a full download.</h1>
          <p className="hero-text">
            The backend keeps session state locally, prioritizes the leading pieces of the chosen video, and falls
            back to live transcoding when the browser cannot read the source container directly.
          </p>
        </div>

        <div className="hero-panel">
          <form className="magnet-form" onSubmit={handleMagnetSubmit}>
            <label htmlFor="magnet-input">Magnet URI</label>
            <textarea
              id="magnet-input"
              rows="4"
              value={magnet}
              placeholder="magnet:?xt=urn:btih:..."
              onChange={(event) => setMagnet(event.target.value)}
            />
            <button type="submit" disabled={isSubmittingMagnet}>
              {isSubmittingMagnet ? "Adding magnet..." : "Add magnet"}
            </button>
          </form>

          <div className="divider" />

          <label className="upload-dropzone" htmlFor="torrent-upload">
            <span className="upload-title">{isUploadingTorrent ? "Uploading torrent..." : "Upload .torrent"}</span>
            <span className="upload-copy">Select a local `.torrent` file to create a new streaming session.</span>
            <input
              id="torrent-upload"
              type="file"
              accept=".torrent"
              disabled={isUploadingTorrent}
              onChange={handleTorrentUpload}
            />
          </label>
        </div>
      </section>

      {banner ? (
        <section className={`banner banner-${banner.kind}`} aria-live="polite">
          <p>{banner.message}</p>
          <button type="button" className="ghost-button" onClick={handleClearBanner}>
            Dismiss
          </button>
        </section>
      ) : null}

      <section className="workspace">
        <aside className="panel library-panel">
          <div className="panel-head">
            <div>
              <p className="eyebrow">Library</p>
              <h2>Recent sessions</h2>
            </div>
            <button type="button" className="secondary-button" onClick={() => refreshAll()} disabled={isRefreshing}>
              {isRefreshing ? "Refreshing..." : "Refresh"}
            </button>
          </div>

          <div className="library-list">
            {sessions.length === 0 ? (
              <EmptyLibrary />
            ) : (
              sessions.map((session) => (
                <SessionCard
                  key={session.id}
                  session={session}
                  isActive={session.id === activeSessionId}
                  onOpen={handleOpenSession}
                />
              ))
            )}
          </div>
        </aside>

        <section className="panel player-panel">
          {!activeSession ? (
            <EmptyPlayer />
          ) : (
            <>
              <div className="player-head">
                <div>
                  <p className={`status-pill tone-${activeSession.status}`}>{activeSession.status.replace(/_/g, " ")}</p>
                  <h2>{activeSession.name || activeSession.infoHash || "Resolving torrent metadata"}</h2>
                </div>
                <div className="metric-grid">
                  <div>
                    <span className="metric-label">Progress</span>
                    <strong>{formatPercent(activeSession.progressRatio)}</strong>
                  </div>
                  <div>
                    <span className="metric-label">Peers</span>
                    <strong>{activeSession.numPeers ?? 0}</strong>
                  </div>
                  <div>
                    <span className="metric-label">Download</span>
                    <strong>{formatRate(activeSession.downloadSpeed)}</strong>
                  </div>
                </div>
              </div>

              <div className="player-stage">
                <video
                  key={streamSource || "empty-stream"}
                  ref={videoRef}
                  className="video-player"
                  controls
                  playsInline
                  preload="metadata"
                  src={streamSource || undefined}
                  onLoadedMetadata={handleLoadedMetadata}
                  onTimeUpdate={queueProgressSave}
                >
                  {subtitleTracks.map((track) => (
                    <track
                      key={track.index}
                      kind={track.kind}
                      label={track.label}
                      srcLang={track.srclang}
                      src={`/api/subtitles/${activeSession.id}/${track.index}`}
                    />
                  ))}
                </video>
              </div>

              <div className="action-row">
                <button type="button" onClick={handlePlay} disabled={!streamSource}>
                  {selectedFile ? "Play stream" : "Choose a file first"}
                </button>
                {streamSource ? (
                  <a className="ghost-link" href={streamSource} target="_blank" rel="noreferrer">
                    Open raw stream
                  </a>
                ) : null}
                {vlcPlaylistSource ? (
                  <a className="ghost-link" href={vlcPlaylistSource}>
                    Download VLC playlist
                  </a>
                ) : null}
                <span className="subtle">
                  {activeSession.progressSeconds > 0
                    ? `Saved progress: ${formatSeconds(activeSession.progressSeconds)}`
                    : "No saved progress yet"}
                </span>
              </div>

              <div className="notice-grid">
                <p className="notice">{formatPlaybackMode(activeSession)}</p>
                {activeSession.errorMessage ? <p className="notice notice-error">{activeSession.errorMessage}</p> : null}
              </div>

              <section className="detail-section">
                <div className="section-head">
                  <div>
                    <p className="eyebrow">Files</p>
                    <h3>{selectedFile ? selectedFile.name : "Choose a playable video file"}</h3>
                  </div>
                  <span className="subtle">
                    {selectedFile ? `${formatBytes(selectedFile.length)} • ${selectedFile.playableDirect ? "Direct play" : "Transcode"}` : "Auto-selection prefers the largest video"}
                  </span>
                </div>

                {videoFiles.length === 0 ? (
                  <div className="empty-inline">
                    <p>No playable video files have been discovered yet.</p>
                  </div>
                ) : (
                  <div className="file-grid">
                    {videoFiles.map((file) => (
                      <button
                        key={file.index}
                        type="button"
                        className={`file-card ${file.index === activeSession.selectedFileIndex ? "active" : ""}`}
                        onClick={() => handleSelectFile(file.index)}
                        disabled={pendingFileIndex === file.index}
                      >
                        <span className="file-card-name">{file.name}</span>
                        <span className="file-card-meta">{formatBytes(file.length)}</span>
                        <span className="file-card-meta">
                          {pendingFileIndex === file.index
                            ? "Selecting..."
                            : file.playableDirect
                              ? "Direct play"
                              : "Transcode required"}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </section>

              <section className="detail-section">
                <div className="section-head">
                  <div>
                    <p className="eyebrow">Subtitles</p>
                    <h3>Sidecar tracks from the torrent</h3>
                  </div>
                </div>

                {subtitleTracks.length === 0 ? (
                  <div className="empty-inline">
                    <p>No matching `.srt` or `.vtt` tracks were found beside the selected video.</p>
                  </div>
                ) : (
                  <div className="chip-row">
                    {subtitleTracks.map((track) => (
                      <span key={track.index} className="subtitle-chip">
                        {track.label}
                      </span>
                    ))}
                  </div>
                )}
              </section>
            </>
          )}
        </section>
      </section>
    </main>
  );
}
