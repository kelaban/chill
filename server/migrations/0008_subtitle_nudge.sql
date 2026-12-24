-- Seconds the viewer moved a track by hand (positive = later), in its copy's own timeline.
ALTER TABLE subtitles ADD COLUMN nudge_s REAL NOT NULL DEFAULT 0;
