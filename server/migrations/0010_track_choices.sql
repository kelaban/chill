-- The audio track picked by hand for a film (DECISIONS D74), for the whole household.
CREATE TABLE audio_choice (
  tmdb_id    INTEGER PRIMARY KEY,
  -- The release it was picked on: there it means that very track, elsewhere its language.
  release_id TEXT,
  -- AudioChoice in domain/audio.ts
  json       TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- What tells a copy's subtitle files apart (DECISIONS D75).
ALTER TABLE subtitles ADD COLUMN name TEXT;   -- the file's or track's own name
ALTER TABLE subtitles ADD COLUMN origin TEXT; -- folder · mkv · opensubtitles
ALTER TABLE subtitles ADD COLUMN pos INTEGER NOT NULL DEFAULT 0; -- order among equals, likeliest first
-- The very file chosen, when it had a name.
ALTER TABLE subtitle_choice ADD COLUMN name TEXT;

-- Saved home, a subtitle gets a Plex-style name; this keeps where it came from.
CREATE TABLE sidecar_origin (
  path   TEXT PRIMARY KEY, -- relative to the library
  name   TEXT,
  origin TEXT,
  pos    INTEGER NOT NULL
);

UPDATE subtitles SET origin = 'mkv' WHERE source = 'embedded';
UPDATE subtitles SET origin = 'opensubtitles' WHERE source = 'opensubtitles';
-- Ask put.io again, once each, for the names of the subtitles it listed before.
UPDATE variants SET subs_checked_at = NULL WHERE location = 'putio';
