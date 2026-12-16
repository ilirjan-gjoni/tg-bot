-- One row per person who wrote to the bot. In a private chat the chat id equals the user id.
CREATE TABLE users (
  user_id       INTEGER PRIMARY KEY,
  username      TEXT,
  first_name    TEXT,
  last_name     TEXT,
  language_code TEXT,
  memory        TEXT NOT NULL DEFAULT '',  -- short lasting notes about this person
  first_seen_at INTEGER NOT NULL,          -- all times are Unix milliseconds
  last_seen_at  INTEGER NOT NULL
);

-- Every message, both directions. AUTOINCREMENT: an id is never used again after /forget,
-- so an old reply token can never match a newer message.
CREATE TABLE messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  text       TEXT NOT NULL,
  update_id  INTEGER UNIQUE,               -- Telegram's id; stops duplicates (user messages only)
  reply_to   INTEGER,                      -- the user message this answers (assistant only)
  status     TEXT CHECK (status IN ('new', 'waiting', 'forwarded', 'answered', 'failed')),
  created_at INTEGER NOT NULL
);

CREATE INDEX messages_by_user ON messages (user_id, id);
