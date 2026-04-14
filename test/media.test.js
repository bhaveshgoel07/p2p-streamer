import test from "node:test";
import assert from "node:assert/strict";
import { guessMimeType, parseRange, selectSubtitleTracks, srtToVtt } from "../src/media.js";

test("guessMimeType covers frontend assets", () => {
  assert.equal(guessMimeType("index.html"), "text/html; charset=utf-8");
  assert.equal(guessMimeType("app.css"), "text/css; charset=utf-8");
  assert.equal(guessMimeType("bundle.js"), "text/javascript; charset=utf-8");
  assert.equal(guessMimeType("playlist.m3u8"), "application/vnd.apple.mpegurl");
});

test("parseRange handles explicit ranges", () => {
  assert.deepEqual(parseRange("bytes=0-99", 500), { start: 0, end: 99 });
  assert.deepEqual(parseRange("bytes=200-", 500), { start: 200, end: 499 });
  assert.deepEqual(parseRange("bytes=-50", 500), { start: 450, end: 499 });
});

test("parseRange rejects invalid values", () => {
  assert.equal(parseRange("bytes=800-900", 500), null);
  assert.equal(parseRange("not-a-range", 500), null);
});

test("selectSubtitleTracks prefers same-directory sidecars", () => {
  const files = [
    { index: 0, name: "Movie.mkv", path: "Movie/Movie.mkv", isSubtitle: false },
    { index: 1, name: "Movie.en.srt", path: "Movie/Movie.en.srt", isSubtitle: true },
    { index: 2, name: "Elsewhere.vtt", path: "Other/Elsewhere.vtt", isSubtitle: true }
  ];

  assert.deepEqual(selectSubtitleTracks(files, 0), [
    {
      index: 1,
      kind: "subtitles",
      label: "Movie.en.srt",
      srclang: "en"
    }
  ]);
});

test("srtToVtt converts timestamps and adds header", () => {
  const converted = srtToVtt("1\n00:00:01,000 --> 00:00:02,000\nHello");

  assert.match(converted, /^WEBVTT/);
  assert.match(converted, /00:00:01.000 --> 00:00:02.000/);
});
