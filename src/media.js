import path from "node:path";

const DIRECT_PLAY_EXTENSIONS = new Set([".mp4", ".m4v", ".webm", ".ogv", ".ogg"]);
const HLS_COPY_EXTENSIONS = new Set([".mp4", ".m4v"]);
const VIDEO_EXTENSIONS = new Set([
  ".mp4",
  ".m4v",
  ".webm",
  ".ogv",
  ".ogg",
  ".mkv",
  ".avi",
  ".mov",
  ".wmv",
  ".flv",
  ".ts",
  ".m2ts",
  ".mpg",
  ".mpeg"
]);
const SUBTITLE_EXTENSIONS = new Set([".vtt", ".srt"]);

const MIME_TYPES = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".txt", "text/plain; charset=utf-8"],
  [".m3u8", "application/vnd.apple.mpegurl"],
  [".svg", "image/svg+xml"],
  [".ico", "image/x-icon"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".map", "application/json; charset=utf-8"],
  [".mp4", "video/mp4"],
  [".m4v", "video/mp4"],
  [".webm", "video/webm"],
  [".ogv", "video/ogg"],
  [".ogg", "video/ogg"],
  [".mkv", "video/x-matroska"],
  [".avi", "video/x-msvideo"],
  [".mov", "video/quicktime"],
  [".wmv", "video/x-ms-wmv"],
  [".flv", "video/x-flv"],
  [".mpeg", "video/mpeg"],
  [".mpg", "video/mpeg"],
  [".ts", "video/mp2t"],
  [".m2ts", "video/mp2t"],
  [".vtt", "text/vtt"],
  [".srt", "application/x-subrip"],
  [".torrent", "application/x-bittorrent"]
]);

export function getExtension(fileName = "") {
  return path.extname(fileName).toLowerCase();
}

export function guessMimeType(fileName = "") {
  return MIME_TYPES.get(getExtension(fileName)) ?? "application/octet-stream";
}

export function isVideoFile(fileName = "") {
  return VIDEO_EXTENSIONS.has(getExtension(fileName));
}

export function isSubtitleFile(fileName = "") {
  return SUBTITLE_EXTENSIONS.has(getExtension(fileName));
}

export function isDirectPlayable(fileName = "") {
  return DIRECT_PLAY_EXTENSIONS.has(getExtension(fileName));
}

export function isHlsCopyCompatible(fileName = "") {
  return HLS_COPY_EXTENSIONS.has(getExtension(fileName));
}

export function describeTorrentFile(file, index) {
  return {
    index,
    name: file.name,
    path: file.path,
    length: file.length,
    extension: getExtension(file.name),
    isVideo: isVideoFile(file.name),
    isSubtitle: isSubtitleFile(file.name),
    playableDirect: isDirectPlayable(file.name),
    mimeType: guessMimeType(file.name)
  };
}

export function pickDefaultVideo(files) {
  return files
    .filter((file) => file.isVideo)
    .sort((left, right) => right.length - left.length)[0] ?? null;
}

function normalizeName(name) {
  return path.basename(name, path.extname(name)).toLowerCase().replace(/[\W_]+/g, "");
}

export function selectSubtitleTracks(files, selectedFileIndex) {
  if (selectedFileIndex == null) {
    return [];
  }

  const selectedFile = files.find((file) => file.index === selectedFileIndex);

  if (!selectedFile) {
    return [];
  }

  const selectedDir = path.dirname(selectedFile.path);
  const selectedBase = normalizeName(selectedFile.name);

  return files
    .filter((file) => file.isSubtitle)
    .filter((file) => {
      const sameDir = path.dirname(file.path) === selectedDir;
      const closeName = normalizeName(file.name).startsWith(selectedBase);

      return sameDir || closeName;
    })
    .map((file) => ({
      index: file.index,
      label: file.name,
      kind: "subtitles",
      srclang: "en"
    }));
}

export function srtToVtt(input) {
  const normalized = input.replace(/\r+/g, "");
  const withHeader = normalized.startsWith("WEBVTT") ? normalized : `WEBVTT\n\n${normalized}`;

  return withHeader.replace(/(\d+)\n(\d{2}:\d{2}:\d{2}),(\d{3}) --> (\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1\n$2.$3 --> $4.$5");
}

export function parseRange(rangeHeader, totalLength) {
  if (!rangeHeader) {
    return {
      start: 0,
      end: totalLength - 1
    };
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());

  if (!match) {
    return null;
  }

  const startText = match[1];
  const endText = match[2];

  let start;
  let end;

  if (startText === "" && endText === "") {
    return null;
  }

  if (startText === "") {
    const suffixLength = Number(endText);

    if (!Number.isFinite(suffixLength) || suffixLength <= 0) {
      return null;
    }

    start = Math.max(totalLength - suffixLength, 0);
    end = totalLength - 1;
  } else {
    start = Number(startText);
    end = endText === "" ? totalLength - 1 : Number(endText);
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || end >= totalLength) {
    return null;
  }

  return { start, end };
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }

  const units = ["B", "KB", "MB", "GB", "TB"];
  const power = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** power;

  return `${value.toFixed(value >= 10 || power === 0 ? 0 : 1)} ${units[power]}`;
}
