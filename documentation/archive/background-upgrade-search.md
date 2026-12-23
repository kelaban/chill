> Completed 2026-12-23 — background upgrade search, DTS no longer penalized, AI upscales demoted (an agreed name-check exception, D54), and put.io subtitle retries shipped. Deviations: reuse window 2 min, not 10 (10 made the first background look re-read the Play-time search); the job keeps `since`, not an attempt count (a job can't requeue itself under its own dedupe key); late subtitles also reach the home copy, a gap the tests exposed. DECISIONS D54–D56, S19.

# Keep looking for the upgrade in the background

**Problem (2026-12-23, American Graffiti):** Play got the 2 GB YTS 1080p WEBRip
and no upgrade was ever fetched, though chill.institute lists several 4K
copies. The upgrade was planned exactly once, from the search made at Play time;
chill.institute's search is slow and may not have everything then, and nothing
ever looked again. Re-ranking the live results also showed the ranker would
have chosen an *AI-upscaled 60 fps* SDR copy over the real UHD Blu-ray HDR10,
because DTS audio cost 4 points.

## 1. Background upgrade search (durable)

- New job `releases.upgrade-search { tmdbId, since }` in the SQLite job queue,
  so it survives closing the app and restarting the server.
- Started when a film starts playing and no upgrade is planned: after the fast
  copy is picked, and again whenever Play/Resume finds a copy already on hand
  (closing and reopening chill, then resuming).
- Each attempt: stop if an upgrade is already downloading or on hand; otherwise
  search chill.institute again (fresh, unless one ran in the last 2 min),
  re-rank, and plan the upgrade against the copy being played. Nothing yet
  → try again later: 3 min, 15 min, 45 min, then 2 h, then stop until the next
  Play. At most one chain per film (dedupe key).
- Good API citizen: ≤ 5 searches per film per Play, spread over hours, through
  the same 2-at-a-time limiter.

## 2. Ranking: DTS works

The household confirms the G3 plays DTS: drop it from `riskyAudio` (TrueHD stays
penalized). The real HDR10 UHD Blu-ray then beats the upscale. The "AI upscaled"
name check is **not** done (it would break "never parse release names"; asked,
not yet agreed).

## 3. Subtitles: don't give up after one empty answer

put.io was asked for a copy's subtitles once, right as the download finished;
an empty or failed answer was final. Now: an empty/failed put.io answer is
re-asked at 5 min, 20 min and 1 h, and when the player opens the copy. A late
find reaches the player over SSE, and the home copy of the same release gets
the sidecars too (it was copied home before put.io had them).

## Tests

- Fixture: the live American Graffiti search (links stripped); its upgrade is
  the HDR10 UHD Blu-ray.
- Integration: a first search without 4K copies, a later one with → the
  background search plans the upgrade; resuming a copy on hand restarts it; the
  job is in the database (survives restarts). Subtitles: an empty first answer,
  then tracks → found on the retry.
