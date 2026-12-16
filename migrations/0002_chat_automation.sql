-- Chat Automation: the bot inside the owner's own Telegram account.

-- One row each time an account connects the bot. Only OWNER_ID's connection is used.
CREATE TABLE connections (
  id           TEXT PRIMARY KEY,               -- business_connection_id
  user_id      INTEGER NOT NULL,
  user_chat_id INTEGER NOT NULL,               -- where the bot writes to that account's owner
  can_reply    INTEGER NOT NULL,
  is_enabled   INTEGER NOT NULL,
  mode         TEXT NOT NULL DEFAULT 'draft' CHECK (mode IN ('draft', 'auto')),
  updated_at   INTEGER NOT NULL
);

-- Chats between the owner and other people. Kept apart from "messages": the same person can
-- also write to the bot directly, and those two chats must never mix.
CREATE TABLE contact_messages (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id             INTEGER NOT NULL,
  contact_name        TEXT NOT NULL,
  role                TEXT NOT NULL CHECK (role IN ('contact', 'owner', 'assistant')),
  text                TEXT NOT NULL,
  telegram_message_id INTEGER NOT NULL,
  status              TEXT CHECK (status IN ('new', 'forwarded', 'drafted', 'answered', 'skipped', 'failed')),
  draft               TEXT,                    -- the suggested answer that waits for the owner
  created_at          INTEGER NOT NULL,
  UNIQUE (chat_id, telegram_message_id)
);

CREATE INDEX contact_messages_by_chat ON contact_messages (chat_id, id);
CREATE INDEX contact_messages_by_age ON contact_messages (created_at);
