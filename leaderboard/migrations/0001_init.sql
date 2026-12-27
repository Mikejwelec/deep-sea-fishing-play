-- One row per player per day. No IP address, email or free text is stored.
CREATE TABLE IF NOT EXISTS scores (
  day     TEXT    NOT NULL,            -- UTC date, YYYY-MM-DD
  id      TEXT    NOT NULL,            -- random device id (32 hex chars)
  a       INTEGER NOT NULL,            -- name part 1 (0..63)
  b       INTEGER NOT NULL,            -- name part 2 (0..63)
  n       INTEGER NOT NULL,            -- name number (0..999)
  cc      TEXT    NOT NULL,            -- country code, 'XX' if unknown
  score   INTEGER NOT NULL,            -- best score of the day
  kg      REAL    NOT NULL,            -- weight that came with the best score
  tries   INTEGER NOT NULL DEFAULT 1,  -- how many times this device submitted today
  created INTEGER NOT NULL,            -- first submit (ms since 1970)
  updated INTEGER NOT NULL,            -- when the best result was set (ms since 1970)
  PRIMARY KEY (day, id)
);
CREATE INDEX IF NOT EXISTS scores_rank ON scores (day, score DESC, kg DESC, updated, id);
CREATE INDEX IF NOT EXISTS scores_cc ON scores (day, cc, score DESC, kg DESC, updated, id);

-- Device ids whose scores are silently ignored.
CREATE TABLE IF NOT EXISTS banned (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);
