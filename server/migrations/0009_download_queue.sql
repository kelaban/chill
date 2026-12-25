-- Films to have ready, first in, first out (D66). A row leaves when the film is played or removed.
CREATE TABLE download_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT, -- the order
  tmdb_id INTEGER NOT NULL UNIQUE,
  acq_id INTEGER,                       -- the fetch it started
  failed TEXT,                          -- why it was given up on
  added_at INTEGER NOT NULL
);
