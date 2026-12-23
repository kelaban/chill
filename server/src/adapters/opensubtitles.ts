import { http, httpJson, limiter } from "../http.js";
import type { ExternalSubtitle, SubtitlesApi } from "./types.js";

// OpenSubtitles through Stremio's public "OpenSubtitles v3" add-on: keyless, by
// IMDb id (and season/episode), optionally by the file's OpenSubtitles hash.
// Same family as Cinemeta. Shape verified live 2026-12-23:
// { subtitles: [{ id, url, lang: "eng", releaseGroup?, releaseFormat?, fpsMilli?, m: "i"|"h", … }] }.

const BASE = "https://opensubtitles-v3.strem.io";

export function opensubtitlesClient(base = BASE): SubtitlesApi {
  const run = limiter(2);
  return {
    async list(q) {
      const id = q.episode ? `series/${q.imdbId}:${q.episode.season}:${q.episode.episode}` : `movie/${q.imdbId}`;
      const extra = q.hash ? `/videoHash=${q.hash.hash}&videoSize=${q.hash.size}` : "";
      const r = await run(() => httpJson<{ subtitles?: any[] }>(`${base}/subtitles/${id}${extra}.json`, { what: "OpenSubtitles add-on", timeoutMs: 15_000 }));
      return (r.subtitles ?? [])
        .filter((s) => s && typeof s.url === "string" && /^https:\/\//.test(s.url))
        .map((s, order): ExternalSubtitle => ({
          id: String(s.id ?? s.url),
          url: s.url,
          lang: String(s.lang ?? ""),
          releaseGroup: s.releaseGroup ?? null,
          releaseFormat: s.releaseFormat ?? null,
          fps: s.fpsMilli ? Number(s.fpsMilli) / 1000 : null,
          hashMatch: s.m === "h",
          order,
        }));
    },
    async text(url) {
      const res = await run(() => http(url, { timeoutMs: 20_000 }));
      if (!res.ok) throw Object.assign(new Error(`subtitle download → HTTP ${res.status}`), { status: res.status });
      return res.text();
    },
  };
}
