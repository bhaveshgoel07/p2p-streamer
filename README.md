# P2P Streamer

Local torrent-backed video streaming app for magnet links and `.torrent` files.

## Features

- Add torrents from a magnet URI or `.torrent` upload.
- Start playback before the file finishes downloading by prioritizing early pieces.
- Serve browser-compatible files directly with HTTP range support.
- Fall back to on-the-fly `ffmpeg` transcoding for unsupported containers.
- Persist recent sessions and watch progress in local SQLite.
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

## Notes

- The backend uses Node's experimental `node:sqlite` module.
- Direct play currently trusts file extensions for browser compatibility decisions.
- Transcode playback is optimized for "start playing now"; seeking support is best-effort.

## Frontend workflow

- `npm start` builds the React client and then starts the backend on `http://localhost:4242`.
- `npm run dev` rebuilds the client once and watches the backend.
- `npm run build:watch` watches the React client if you are editing frontend code in another terminal.
