import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ROOT_DIR = path.resolve(__dirname, "..");
export const PUBLIC_DIR = path.join(ROOT_DIR, "public");
export const DATA_DIR = path.resolve(process.env.DATA_DIR ?? path.join(ROOT_DIR, "data"));
export const TORRENTS_DIR = path.join(DATA_DIR, "torrents");
export const DOWNLOADS_DIR = path.join(DATA_DIR, "downloads");
export const TEMP_DIR = path.join(DATA_DIR, "temp");
export const DB_PATH = path.join(DATA_DIR, "app.db");
export const PORT = Number(process.env.PORT ?? 4242);
export const HOST = process.env.HOST ?? "127.0.0.1";
export const BOOTSTRAP_BYTES = 64 * 1024 * 1024;
export const STATUS_STREAMING_WINDOW_MS = 20_000;
export const HLS_SEGMENT_SECONDS = 4;
export const AZURE_STORAGE_CONNECTION_STRING = process.env.AZURE_STORAGE_CONNECTION_STRING ?? "";
export const AZURE_STORAGE_CONTAINER = process.env.AZURE_STORAGE_CONTAINER ?? "streams";
export const AZURE_CDN_BASE_URL = (process.env.AZURE_CDN_BASE_URL ?? "").replace(/\/+$/, "");
export const AZURE_WEB_PUBSUB_CONNECTION_STRING = process.env.AZURE_WEB_PUBSUB_CONNECTION_STRING ?? "";
export const AZURE_WEB_PUBSUB_HUB = process.env.AZURE_WEB_PUBSUB_HUB ?? "watch-party";
