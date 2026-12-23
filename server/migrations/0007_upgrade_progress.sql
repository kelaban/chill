-- When a transfer last moved forward, so an upgrade that stalls can give way to the next release (D59).
ALTER TABLE acquisitions ADD COLUMN progress_at INTEGER;
