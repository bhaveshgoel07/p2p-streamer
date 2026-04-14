import Hls from "hls.js";
import { startTransition, useEffect, useEffectEvent, useRef, useState } from "react";

const SESSION_POLL_MS = 3_000;
const ACTIVE_ROOM_POLL_MS = 2_500;
const PROGRESS_THROTTLE_MS = 5_000;
const HOST_SYNC_INTERVAL_MS = 5_000;

function readHashRoomId() {
  if (typeof window === "undefined") {
    return null;
  }

  const match = /^#room\/([^/]+)$/.exec(window.location.hash);
  return match ? decodeURIComponent(match[1]) : null;
}

function writeHashRoomId(roomId) {
  const nextHash = roomId ? `#room/${encodeURIComponent(roomId)}` : "";
  const nextUrl = `${window.location.pathname}${window.location.search}${nextHash}`;
  window.history.replaceState(null, "", nextUrl);
}

function getHostStorageKey(roomId) {
  return `watch-party-host:${roomId}`;
}

function getParticipantStorageKey(roomId) {
  return `watch-party-user:${roomId}`;
}

function ensureParticipantId(roomId, hostId) {
  const hostKey = getHostStorageKey(roomId);
  const participantKey = getParticipantStorageKey(roomId);
  const storedHostId = window.localStorage.getItem(hostKey);

  if (storedHostId && storedHostId === hostId) {
    window.localStorage.setItem(participantKey, hostId);
    return hostId;
  }

  const existing = window.localStorage.getItem(participantKey);

  if (existing) {
    return existing;
  }

  const created = window.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  window.localStorage.setItem(participantKey, created);
  return created;
}

function rememberHost(roomId, hostId) {
  if (typeof window === "undefined") {
    return;
  }

  window.localStorage.setItem(getHostStorageKey(roomId), hostId);
  window.localStorage.setItem(getParticipantStorageKey(roomId), hostId);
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
    return "Waiting for a playable file selection before packaging HLS output.";
  }

  if (session.playbackMode === "transcode") {
    return "The backend is transcoding the selected file into 4-second HLS segments before publishing them for the room.";
  }

  return "The backend is repackaging the selected file into HLS so the CDN can fan the stream out to every viewer in the room.";
}

function SessionCard({ session, isActive, onOpen }) {
  return (
    <button
      type="button"
      className={`session-card ${isActive ? "active" : ""}`}
      onClick={() => onOpen(session)}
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
        <span>{session.roomId ? `Room ${session.roomId}` : "Create room"}</span>
      </div>
    </button>
  );
}

function EmptyLibrary() {
  return (
    <div className="empty-card">
      <p className="eyebrow">No rooms yet</p>
      <h3>Paste a magnet link or upload a torrent to create a watch party.</h3>
      <p>The backend will resolve the torrent, package HLS output, and create a shareable room automatically.</p>
    </div>
  );
}

function EmptyPlayer() {
  return (
    <div className="empty-card empty-card-wide">
      <p className="eyebrow">Watch party</p>
      <h2>Open a room to start synchronized playback.</h2>
      <p>Hosts control play, pause, and seeking while guests follow the same HLS stream from the shared room URL.</p>
    </div>
  );
}

export default function App() {
  const videoRef = useRef(null);
  const hlsRef = useRef(null);
  const wsRef = useRef(null);
  const progressTimerRef = useRef(null);
  const lastProgressSentAtRef = useRef(0);
  const restoredProgressKeyRef = useRef("");
  const refreshInFlightRef = useRef(false);
  const nextAckIdRef = useRef(1);
  const applyingRemoteRef = useRef(false);

  const [magnet, setMagnet] = useState("");
  const [sessions, setSessions] = useState([]);
  const [activeRoomId, setActiveRoomId] = useState(() => readHashRoomId());
  const [activeRoom, setActiveRoom] = useState(null);
  const [activeSession, setActiveSession] = useState(null);
  const [participantId, setParticipantId] = useState("");
  const [banner, setBanner] = useState(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isSubmittingMagnet, setIsSubmittingMagnet] = useState(false);
  const [isUploadingTorrent, setIsUploadingTorrent] = useState(false);
  const [pendingFileIndex, setPendingFileIndex] = useState(null);
  const [socketState, setSocketState] = useState("idle");

  const selectedFile =
    activeSession?.files?.find((file) => file.index === activeSession.selectedFileIndex) ?? null;
  const videoFiles = (activeSession?.files ?? []).filter((file) => file.isVideo);
  const subtitleTracks = activeSession?.subtitleTracks ?? [];
  const streamSource = activeSession?.playlistUrl ?? "";
  const vlcPlaylistSource =
    activeSession?.id && selectedFile ? `/api/vlc/${activeSession.id}?v=${encodeURIComponent(activeSession.updatedAt ?? "")}` : "";
  const isHost = Boolean(activeRoom && participantId && participantId === activeRoom.hostId);

  const sendRoomMessage = useEffectEvent((payload) => {
    const socket = wsRef.current;

    if (!socket || socket.readyState !== WebSocket.OPEN || !activeRoomId) {
      return;
    }

    socket.send(
      JSON.stringify({
        type: "sendToGroup",
        group: activeRoomId,
        dataType: "json",
        data: payload,
        ackId: nextAckIdRef.current++
      })
    );
  });

  const broadcastHostState = useEffectEvent((action) => {
    if (!isHost || applyingRemoteRef.current || !activeRoomId || !participantId) {
      return;
    }

    const video = videoRef.current;

    if (!video) {
      return;
    }

    sendRoomMessage({
      action,
      actorId: participantId,
      paused: video.paused,
      time: Number.isFinite(video.currentTime) ? video.currentTime : 0
    });
  });

  const refreshAll = useEffectEvent(async ({ silent = false } = {}) => {
    if (refreshInFlightRef.current) {
      return;
    }

    refreshInFlightRef.current = true;

    if (!silent) {
      setIsRefreshing(true);
    }

    const routeRoomId = readHashRoomId() ?? activeRoomId;

    try {
      const [sessionsPayload, roomPayload] = await Promise.all([
        requestJson("/api/torrents"),
        routeRoomId
          ? requestJson(`/api/rooms/${routeRoomId}`).catch((error) => {
              if (error.status === 404) {
                return { missing: true, room: null, session: null };
              }

              throw error;
            })
          : Promise.resolve({ room: null, session: null })
      ]);

      if (roomPayload.missing) {
        writeHashRoomId(null);
      }

      startTransition(() => {
        setSessions(sessionsPayload.sessions ?? []);
        setActiveRoomId(roomPayload.missing ? null : routeRoomId);
        setActiveRoom(roomPayload.room ?? null);
        setActiveSession(roomPayload.session ?? null);
      });

      if (roomPayload.missing) {
        setBanner({
          kind: "info",
          message: "The requested room no longer exists. Pick another room from the library."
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

    if (!isHost || !activeSession?.id || !video || !Number.isFinite(video.currentTime)) {
      return;
    }

    const now = Date.now();

    if (now - lastProgressSentAtRef.current < PROGRESS_THROTTLE_MS) {
      return;
    }

    lastProgressSentAtRef.current = now;

    try {
      await requestJson(`/api/progress/${activeSession.id}`, {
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

  const applyRoomMessage = useEffectEvent(async (payload) => {
    if (!payload || payload.actorId === participantId || isHost) {
      return;
    }

    const video = videoRef.current;

    if (!video) {
      return;
    }

    applyingRemoteRef.current = true;

    try {
      if (Number.isFinite(payload.time)) {
        const drift = Math.abs(video.currentTime - payload.time);

        if (payload.action === "SEEK" || payload.action === "SYNC" || drift > 0.75) {
          video.currentTime = payload.time;
        }
      }

      if (payload.action === "PLAY" || (payload.action === "SYNC" && payload.paused === false)) {
        try {
          await video.play();
        } catch {
          setBanner({
            kind: "info",
            message: "The host resumed playback, but the browser blocked autoplay. Interact with the page to continue."
          });
        }
      }

      if (payload.action === "PAUSE" || (payload.action === "SYNC" && payload.paused === true)) {
        video.pause();
      }
    } finally {
      window.setTimeout(() => {
        applyingRemoteRef.current = false;
      }, 0);
    }
  });

  useEffect(() => {
    refreshAll();
  }, [activeRoomId]);

  useEffect(() => {
    const interval = window.setInterval(() => {
      refreshAll({ silent: true });
    }, activeRoomId ? ACTIVE_ROOM_POLL_MS : SESSION_POLL_MS);

    return () => {
      window.clearInterval(interval);
    };
  }, [activeRoomId]);

  useEffect(() => {
    const handleHashChange = () => {
      setActiveRoomId(readHashRoomId());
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
    const video = videoRef.current;

    if (!video) {
      return undefined;
    }

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    video.removeAttribute("src");
    video.load();

    if (!streamSource) {
      return undefined;
    }

    if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = streamSource;
      return () => {
        video.removeAttribute("src");
        video.load();
      };
    }

    if (!Hls.isSupported()) {
      setBanner({
        kind: "error",
        message: "This browser cannot play HLS streams."
      });
      return undefined;
    }

    const hls = new Hls();
    hlsRef.current = hls;
    hls.loadSource(streamSource);
    hls.attachMedia(video);
    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (data.fatal) {
        setBanner({
          kind: "error",
          message: "The HLS player hit a fatal error while loading the room stream."
        });
      }
    });

    return () => {
      hls.destroy();
      if (hlsRef.current === hls) {
        hlsRef.current = null;
      }
    };
  }, [streamSource]);

  useEffect(() => {
    if (!activeRoomId || !activeRoom?.hostId) {
      setParticipantId("");
      setSocketState("idle");
      wsRef.current?.close();
      wsRef.current = null;
      return undefined;
    }

    const resolvedParticipantId = ensureParticipantId(activeRoomId, activeRoom.hostId);
    setParticipantId(resolvedParticipantId);
    setSocketState("connecting");

    let cancelled = false;
    let socket = null;

    (async () => {
      try {
        const auth = await requestJson(
          `/api/room/${activeRoomId}/auth?userId=${encodeURIComponent(resolvedParticipantId)}`
        );

        if (cancelled) {
          return;
        }

        socket = new WebSocket(auth.url, "json.webpubsub.azure.v1");
        wsRef.current = socket;

        socket.addEventListener("open", () => {
          setSocketState("connected");
          socket.send(
            JSON.stringify({
              type: "joinGroup",
              group: activeRoomId,
              ackId: nextAckIdRef.current++
            })
          );

          if (resolvedParticipantId === activeRoom.hostId) {
            window.setTimeout(() => {
              broadcastHostState("SYNC");
            }, 400);
          }
        });

        socket.addEventListener("close", () => {
          setSocketState("disconnected");

          if (wsRef.current === socket) {
            wsRef.current = null;
          }
        });

        socket.addEventListener("error", () => {
          setSocketState("error");
        });

        socket.addEventListener("message", (event) => {
          const message = JSON.parse(event.data);

          if (message.type === "message" && message.group === activeRoomId && message.dataType === "json") {
            applyRoomMessage(message.data);
          }
        });
      } catch (error) {
        if (!cancelled) {
          setSocketState("error");
          setBanner({
            kind: "error",
            message: `Failed to connect room sync: ${error.message}`
          });
        }
      }
    })();

    return () => {
      cancelled = true;

      if (socket) {
        socket.close();
      }

      if (wsRef.current === socket) {
        wsRef.current = null;
      }
    };
  }, [activeRoomId, activeRoom?.hostId]);

  useEffect(() => {
    if (!isHost || !streamSource) {
      return undefined;
    }

    const interval = window.setInterval(() => {
      broadcastHostState("SYNC");
    }, HOST_SYNC_INTERVAL_MS);

    return () => {
      window.clearInterval(interval);
    };
  }, [isHost, streamSource, activeRoomId]);

  useEffect(() => {
    const handleBeforeUnload = () => {
      const video = videoRef.current;

      if (!isHost || !activeSession?.id || !video || !Number.isFinite(video.currentTime)) {
        return;
      }

      navigator.sendBeacon(
        `/api/progress/${activeSession.id}`,
        new Blob([JSON.stringify({ positionSeconds: video.currentTime })], {
          type: "application/json"
        })
      );
    };

    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
    };
  }, [activeSession?.id, isHost]);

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

      rememberHost(payload.room.roomId, payload.room.hostId);
      setMagnet("");
      writeHashRoomId(payload.room.roomId);
      setActiveRoomId(payload.room.roomId);
      setBanner({
        kind: "success",
        message: `Room ${payload.room.roomId} created. Share the URL and wait for HLS packaging to finish.`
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

      rememberHost(payload.room.roomId, payload.room.hostId);
      writeHashRoomId(payload.room.roomId);
      setActiveRoomId(payload.room.roomId);
      setBanner({
        kind: "success",
        message: `${file.name} uploaded. Share the room link once the playlist is ready.`
      });
      await refreshAll({ silent: true });
    } catch (error) {
      setBanner({ kind: "error", message: error.message });
    } finally {
      event.target.value = "";
      setIsUploadingTorrent(false);
    }
  }

  async function handleOpenSession(session) {
    try {
      if (session.roomId) {
        writeHashRoomId(session.roomId);
        setActiveRoomId(session.roomId);
        return;
      }

      const payload = await requestJson("/api/rooms", {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ sessionId: session.id })
      });

      rememberHost(payload.room.roomId, payload.room.hostId);
      writeHashRoomId(payload.room.roomId);
      setActiveRoomId(payload.room.roomId);
      await refreshAll({ silent: true });
    } catch (error) {
      setBanner({ kind: "error", message: error.message });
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
        message: "Room source updated. The backend is regenerating HLS output for the selected file."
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
        message: "Autoplay was blocked by the browser. Use the play button once to enable room sync."
      });
    }
  }

  async function handleCopyRoomLink() {
    if (!activeRoomId || typeof window === "undefined") {
      return;
    }

    const roomLink = `${window.location.origin}${window.location.pathname}${window.location.search}#room/${encodeURIComponent(activeRoomId)}`;

    try {
      await navigator.clipboard.writeText(roomLink);
      setBanner({
        kind: "success",
        message: "Room link copied to the clipboard."
      });
    } catch {
      setBanner({
        kind: "info",
        message: roomLink
      });
    }
  }

  function handleClearBanner() {
    setBanner(null);
  }

  function handleLoadedMetadata() {
    if (!activeSession || activeSession.progressSeconds <= 0 || !videoRef.current) {
      return;
    }

    const restoreKey = `${activeSession.id}:${activeSession.progressSeconds}:${streamSource}`;

    if (restoredProgressKeyRef.current === restoreKey) {
      return;
    }

    videoRef.current.currentTime = activeSession.progressSeconds;
    restoredProgressKeyRef.current = restoreKey;
  }

  function handlePlayEvent() {
    queueProgressSave();
    broadcastHostState("PLAY");
  }

  function handlePauseEvent() {
    queueProgressSave();
    broadcastHostState("PAUSE");
  }

  function handleSeekedEvent() {
    queueProgressSave();
    broadcastHostState("SEEK");
  }

  const roomLink =
    typeof window !== "undefined" && activeRoomId
      ? `${window.location.origin}${window.location.pathname}${window.location.search}#room/${encodeURIComponent(activeRoomId)}`
      : "";

  return (
    <main className="app-shell">
      <div className="ambient ambient-one" />
      <div className="ambient ambient-two" />

      <section className="hero">
        <div className="hero-copy">
          <p className="eyebrow">Azure-backed watch party</p>
          <h1>Turn a torrent into a synchronized HLS room that multiple viewers can watch together.</h1>
          <p className="hero-text">
            The backend downloads and packages HLS segments, Azure Blob Storage and CDN fan the stream out, and Azure
            Web PubSub keeps every guest aligned with the host&apos;s playback.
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
              {isSubmittingMagnet ? "Creating room..." : "Create room from magnet"}
            </button>
          </form>

          <div className="divider" />

          <label className="upload-dropzone" htmlFor="torrent-upload">
            <span className="upload-title">{isUploadingTorrent ? "Uploading torrent..." : "Upload .torrent"}</span>
            <span className="upload-copy">Select a local `.torrent` file to create a new watch room.</span>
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
              <h2>Recent sources</h2>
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
                  isActive={session.roomId === activeRoomId}
                  onOpen={handleOpenSession}
                />
              ))
            )}
          </div>
        </aside>

        <section className="panel player-panel">
          {!activeSession || !activeRoom ? (
            <EmptyPlayer />
          ) : (
            <>
              <div className="player-head">
                <div>
                  <p className={`status-pill tone-${activeSession.status}`}>{activeSession.status.replace(/_/g, " ")}</p>
                  <h2>{activeSession.name || activeSession.infoHash || "Resolving torrent metadata"}</h2>
                  <p className="subtle">
                    Room {activeRoom.roomId} • {isHost ? "Host controls enabled" : "Guest mode"} • Sync {socketState}
                  </p>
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
                  key={activeSession.id || "empty-room"}
                  ref={videoRef}
                  className="video-player"
                  controls={isHost}
                  playsInline
                  preload="metadata"
                  onLoadedMetadata={handleLoadedMetadata}
                  onTimeUpdate={queueProgressSave}
                  onPlay={handlePlayEvent}
                  onPause={handlePauseEvent}
                  onSeeked={handleSeekedEvent}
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
                <button type="button" onClick={handlePlay} disabled={!streamSource || !isHost}>
                  {selectedFile ? (isHost ? "Play for room" : "Host controls playback") : "Choose a file first"}
                </button>
                <button type="button" className="secondary-button" onClick={handleCopyRoomLink} disabled={!roomLink}>
                  Copy room link
                </button>
                {streamSource ? (
                  <a className="ghost-link" href={streamSource} target="_blank" rel="noreferrer">
                    Open HLS playlist
                  </a>
                ) : null}
                {vlcPlaylistSource ? (
                  <a className="ghost-link" href={vlcPlaylistSource}>
                    Download VLC playlist
                  </a>
                ) : null}
                <span className="subtle">
                  {activeSession.progressSeconds > 0
                    ? `Saved host progress: ${formatSeconds(activeSession.progressSeconds)}`
                    : "No saved host progress yet"}
                </span>
              </div>

              <div className="notice-grid">
                <p className="notice">{formatPlaybackMode(activeSession)}</p>
                {activeSession.errorMessage ? <p className="notice notice-error">{activeSession.errorMessage}</p> : null}
              </div>

              <section className="detail-section">
                <div className="section-head">
                  <div>
                    <p className="eyebrow">Room</p>
                    <h3>{roomLink || `#room/${activeRoom.roomId}`}</h3>
                  </div>
                  <span className="subtle">{isHost ? "Guests will follow your actions." : "Playback stays synced to the host."}</span>
                </div>
              </section>

              <section className="detail-section">
                <div className="section-head">
                  <div>
                    <p className="eyebrow">Files</p>
                    <h3>{selectedFile ? selectedFile.name : "Choose a playable video file"}</h3>
                  </div>
                  <span className="subtle">
                    {selectedFile
                      ? `${formatBytes(selectedFile.length)} • ${selectedFile.playableDirect ? "Direct-to-HLS" : "Transcoded HLS"}`
                      : "Auto-selection prefers the largest video"}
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
                        disabled={!isHost || pendingFileIndex === file.index}
                      >
                        <span className="file-card-name">{file.name}</span>
                        <span className="file-card-meta">{formatBytes(file.length)}</span>
                        <span className="file-card-meta">
                          {pendingFileIndex === file.index
                            ? "Updating room..."
                            : file.playableDirect
                              ? "Direct-to-HLS"
                              : "Transcode to HLS"}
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
