import type { TelegramUser } from './telegram';

export type Status = 'new' | 'waiting' | 'forwarded' | 'answered' | 'failed';

export interface HistoryItem<Role = 'user' | 'assistant'> {
  role: Role;
  text: string;
  at: string;
}

export const HOUR = 60 * 60 * 1000;
/** An answer can come late, for example after an AI usage limit resets. */
const REPLY_WINDOW = 7 * 24 * HOUR;
/** Keeps one very long old message from filling the whole history. */
const HISTORY_TEXT_LIMIT = 2000;

/** Saves the person, or updates their name. Returns the notes we keep about them. */
export async function saveUser(db: D1Database, user: TelegramUser): Promise<string> {
  const now = Date.now();
  const row = await db
    .prepare(
      `INSERT INTO users (user_id, username, first_name, last_name, language_code, first_seen_at, last_seen_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
       ON CONFLICT (user_id) DO UPDATE SET
         username = excluded.username,
         first_name = excluded.first_name,
         last_name = excluded.last_name,
         language_code = excluded.language_code,
         last_seen_at = excluded.last_seen_at
       RETURNING memory`,
    )
    .bind(
      user.id,
      user.username ?? null,
      user.first_name,
      user.last_name ?? null,
      user.language_code ?? null,
      now,
    )
    .first<{ memory: string }>();
  return row?.memory ?? '';
}

export async function findByUpdate(db: D1Database, updateId: number) {
  return db
    .prepare('SELECT id, status FROM messages WHERE update_id = ?')
    .bind(updateId)
    .first<{ id: number; status: Status }>();
}

/** Saves a message from a person. A repeated update returns the row that is already there. */
export async function saveUserMessage(
  db: D1Database,
  userId: number,
  updateId: number,
  text: string,
  sentAt: number,
): Promise<{ id: number; status: Status }> {
  const row = await db
    .prepare(
      `INSERT INTO messages (user_id, role, text, update_id, status, created_at)
       VALUES (?, 'user', ?, ?, 'new', ?)
       ON CONFLICT (update_id) DO UPDATE SET update_id = excluded.update_id
       RETURNING id, status`,
    )
    .bind(userId, text, updateId, sentAt)
    .first<{ id: number; status: Status }>();
  if (!row) throw new Error('The message was not saved.');
  return row;
}

/** How many messages the person sent in the hour before "until". */
export async function countLastHour(db: D1Database, userId: number, until: number): Promise<number> {
  const count = await db
    .prepare(`SELECT COUNT(*) AS n FROM messages WHERE user_id = ? AND role = 'user' AND created_at > ?`)
    .bind(userId, until - HOUR)
    .first<number>('n');
  return count ?? 0;
}

/** The newest messages before this one, oldest first. */
export async function getHistory(
  db: D1Database,
  userId: number,
  beforeId: number,
  limit: number,
): Promise<HistoryItem[]> {
  const { results } = await db
    .prepare('SELECT role, text, created_at FROM messages WHERE user_id = ? AND id < ? ORDER BY id DESC LIMIT ?')
    .bind(userId, beforeId, limit)
    .all<{ role: 'user' | 'assistant'; text: string; created_at: number }>();
  return toHistory(results);
}

/** Turns rows that are newest first into a history that is oldest first. */
export function toHistory<Role>(rows: { role: Role; text: string; created_at: number }[]): HistoryItem<Role>[] {
  return rows.reverse().map((row) => ({
    role: row.role,
    text: row.text.length > HISTORY_TEXT_LIMIT ? `${row.text.slice(0, HISTORY_TEXT_LIMIT)} [...]` : row.text,
    at: new Date(row.created_at).toISOString(),
  }));
}

/** Never changes a message that already has its answer: a fast answer can come first. */
export async function setStatus(db: D1Database, messageId: number, status: Status): Promise<void> {
  await db
    .prepare(`UPDATE messages SET status = ? WHERE id = ? AND status != 'answered'`)
    .bind(status, messageId)
    .run();
}

/**
 * Reserves a message for one answer, so two answers at the same time cannot both go out.
 * Returns the user id, or why there is nothing to answer.
 */
export async function claimForReply(
  db: D1Database,
  messageId: number,
): Promise<{ userId: number } | 'missing' | 'answered'> {
  const claimed = await db
    .prepare(
      `UPDATE messages SET status = 'answered'
       WHERE id = ? AND role = 'user' AND status != 'answered' AND created_at > ?
       RETURNING user_id`,
    )
    .bind(messageId, Date.now() - REPLY_WINDOW)
    .first<{ user_id: number }>();
  if (claimed) return { userId: claimed.user_id };
  const status = await db
    .prepare('SELECT status FROM messages WHERE id = ?')
    .bind(messageId)
    .first<Status>('status');
  return status === 'answered' ? 'answered' : 'missing';
}

/** Gives the message back after a failed send, so the answer can be tried again. */
export async function releaseClaim(db: D1Database, messageId: number): Promise<void> {
  await db.prepare(`UPDATE messages SET status = 'forwarded' WHERE id = ?`).bind(messageId).run();
}

/** Saves the answer and, when given, the new notes about the person. */
export async function saveReply(
  db: D1Database,
  userId: number,
  messageId: number,
  text: string,
  memory: string | undefined,
): Promise<void> {
  // "SELECT ... FROM users" saves nothing when the person used /forget in the meantime.
  const statements = [
    db
      .prepare(
        `INSERT INTO messages (user_id, role, text, reply_to, created_at)
         SELECT user_id, 'assistant', ?, ?, ? FROM users WHERE user_id = ?`,
      )
      .bind(text, messageId, Date.now(), userId),
  ];
  if (memory !== undefined) {
    statements.push(db.prepare('UPDATE users SET memory = ? WHERE user_id = ?').bind(memory, userId));
  }
  await db.batch(statements);
}

/** Deletes everything about a person. */
export async function forgetUser(db: D1Database, userId: number): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM messages WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM users WHERE user_id = ?').bind(userId),
  ]);
}
