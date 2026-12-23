-- Subtitles from an open source (OpenSubtitles, via Stremio's keyless add-on) when
-- a copy has no English track of its own, and their sync to the copy's speech.
-- SQLite can't change a CHECK constraint in place: rebuild the table.
CREATE TABLE subtitles_new (
  id         TEXT PRIMARY KEY,
  variant_id TEXT NOT NULL,
  -- putio: put.io's subtitle key · sidecar: path relative to the library · embedded: stream index (0:s:N)
  -- opensubtitles: the subtitle file's download URL
  source     TEXT NOT NULL CHECK (source IN ('putio', 'sidecar', 'embedded', 'opensubtitles')),
  ref        TEXT NOT NULL,
  language   TEXT,
  label      TEXT NOT NULL,
  forced     INTEGER NOT NULL DEFAULT 0,
  sdh        INTEGER NOT NULL DEFAULT 0,
  codec      TEXT,
  rank       INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  -- copy time = sync_scale · subtitle time + sync_shift, once synced to the copy's speech
  sync_scale REAL,
  sync_shift REAL,
  -- NULL: not attempted · synced · unsure (left as published)
  sync_state TEXT
);
INSERT INTO subtitles_new (id, variant_id, source, ref, language, label, forced, sdh, codec, rank, created_at)
  SELECT id, variant_id, source, ref, language, label, forced, sdh, codec, rank, created_at FROM subtitles;
DROP TABLE subtitles;
ALTER TABLE subtitles_new RENAME TO subtitles;
CREATE INDEX subtitles_variant ON subtitles (variant_id);
