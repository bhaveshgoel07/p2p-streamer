# P2P Streamer

Torrent-backed watch party app that packages HLS output for shared playback.

## Features

- Add torrents from a magnet URI or `.torrent` upload and create a shareable room automatically.
- Package the selected video into 4-second HLS segments with `ffmpeg`.
- Upload HLS playlists and segments to Azure Blob Storage for CDN delivery.
- Keep room playback synchronized through Azure Web PubSub host/guest events.
- Persist torrent sessions, rooms, and host progress in local SQLite.
- Load sidecar subtitles from the torrent and convert `.srt` to WebVTT on the fly.
- React frontend bundled with Vite and served by the same Node backend.

## Requirements

- Node.js 22+
- `ffmpeg` available on `PATH`

## Run

```bash
npm install
npm start
```

The app listens on `http://localhost:4242`.

## Required environment variables

The Azure infrastructure is assumed to be provisioned already.

```bash
AZURE_STORAGE_CONNECTION_STRING=...
AZURE_STORAGE_CONTAINER=streams
AZURE_CDN_BASE_URL=https://your-cdn.azureedge.net
AZURE_WEB_PUBSUB_CONNECTION_STRING=...
AZURE_WEB_PUBSUB_HUB=watch-party
```

If the Azure storage connection string is omitted, the server falls back to serving HLS artifacts locally from `/api/hls/:sessionId/...`.

## Notes

- The backend uses Node's experimental `node:sqlite` module.
- Direct-to-HLS repackaging currently assumes MP4/M4V inputs are safe for stream copy and falls back to transcoding on failure.
- HLS packaging is optimized for fast room startup rather than multi-bitrate adaptive output.

## Frontend workflow

- `npm start` builds the React client and then starts the backend on `http://localhost:4242`.
- `npm run dev` rebuilds the client once and watches the backend.
- `npm run build:watch` watches the React client if you are editing frontend code in another terminal.
