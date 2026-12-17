// Chat Automation: people write to the owner's own Telegram account, and the bot helps to answer.
// In draft mode (the default) the owner approves each answer with a button. In auto mode it goes out at once.
import { makeReplyToken } from './crypto';
import { HOUR, toHistory } from './db';
import type { Env } from './env';
import { forwardToOpenBot } from './openbot';
import {
  call,
  readText,
  sendMessage,
  sentAt,
  type BusinessConnection,
  type CallbackQuery,
  type TelegramMessage,
  type TelegramUpdate,
} from './telegram';

const KEEP_DAYS = 30;
const DAY = 24 * HOUR;
/** Leaves room in the owner's preview for the question above the draft. */
const MAX_ANSWER = 3500;
/** Telegram's own account. It sends login codes, which must never leave Telegram. */
const TELEGRAM_SERVICE = 777000;

type Mode = 'draft' | 'auto';
interface Connection {
  id: string;
  user_id: number;
  user_chat_id: number;
  can_reply: number;
  is_enabled: number;
  mode: Mode;
}
interface Result {
  status: number;
  body: { ok: boolean; error?: string; result?: string };
}

const MODE_TEXT: Record<Mode, string> = {
  draft:
    'Draft mode: when someone writes to you, I show you an answer here and send it only after you press Send.\n' +
    'Send /auto to let me answer at once.',
  auto:
    'Automatic mode: I answer people who write to you at once, in your name, without asking you.\n' +
    'Send /draft to approve each answer first.',
};
const PRIVACY_TEXT =
  `I save these chats for ${KEEP_DAYS} days and pass them to your OpenBot agent, which writes the answers. ` +
  'Send /forgetcontacts to erase them.';

export const isOwner = (env: Env, userId: number) => String(userId) === env.OWNER_ID;

/** Tells the owner something in the bot chat. A failed notice never stops the work. */
async function tell(env: Env, chatId: number, text: string): Promise<void> {
  await sendMessage(env, chatId, text).catch((error) => console.error('Notice not sent:', error));
}

// --- Updates from Telegram. The returned number is the HTTP status: an error means "send it again later". ---

export async function handleContactUpdate(update: TelegramUpdate, env: Env): Promise<number> {
  if (update.business_connection) await onConnection(env, update.business_connection);
  if (update.callback_query) await onButton(env, update.callback_query);
  if (update.business_message) return onMessage(env, update.update_id, update.business_message);

  const edited = update.edited_business_message;
  if (edited && (await ownerConnection(env, edited.business_connection_id))) {
    await env.DB.prepare('UPDATE contact_messages SET text = ? WHERE chat_id = ? AND telegram_message_id = ?')
      .bind(readText(edited) || '[file]', edited.chat.id, edited.message_id)
      .run();
  }
  const deleted = update.deleted_business_messages;
  if (deleted && (await ownerConnection(env, deleted.business_connection_id))) {
    await env.DB.prepare(
      `DELETE FROM contact_messages
       WHERE chat_id = ? AND telegram_message_id IN (SELECT value FROM json_each(?))`,
    )
      .bind(deleted.chat.id, JSON.stringify(deleted.message_ids))
      .run();
  }
  return 200;
}

async function onConnection(env: Env, connection: BusinessConnection): Promise<void> {
  const saved = await saveConnection(env, connection);
  if (!isOwner(env, connection.user.id)) {
    if (connection.is_enabled) {
      await tell(
        env,
        connection.user_chat_id,
        `This bot is private, so I ignore your chats. Please disconnect me. Your Telegram ID is ${connection.user.id}.`,
      );
    }
    return;
  }
  if (!connection.is_enabled) {
    await tell(env, connection.user_chat_id, 'Disconnected. I no longer see or answer your chats.');
  } else if (!saved.can_reply) {
    await tell(
      env,
      connection.user_chat_id,
      'Connected, but I may not reply yet. In Chat Automation, allow me to reply to messages.',
    );
  } else {
    await tell(env, connection.user_chat_id, `Connected to your account.\n\n${MODE_TEXT[saved.mode]}\n\n${PRIVACY_TEXT}`);
  }
}

async function onMessage(env: Env, updateId: number, message: TelegramMessage): Promise<number> {
  const { chat, from } = message;
  const connection = await ownerConnection(env, message.business_connection_id);
  if (!connection?.can_reply || !from || chat.type !== 'private') return 200;
  // Never read chats with Telegram itself, with bots (codes and keys arrive there), or Saved Messages.
  const ownBotId = Number(env.TELEGRAM_BOT_TOKEN.split(':')[0]);
  if ([TELEGRAM_SERVICE, ownBotId, connection.user_id].includes(chat.id)) return 200;
  if (from.is_bot || message.sender_business_bot || /bot$/i.test(chat.username ?? '')) return 200;

  const name = [chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username || 'Someone';
  const text = readText(message);
  const sent = sentAt(message);

  if (from.id === connection.user_id) {
    if (message.is_from_offline) return 200; // an automatic greeting does not mean that the owner is there
    // The owner answered personally, so an answer that is on its way is no longer needed.
    await env.DB.batch([
      insertMessage(env, chat.id, name, 'owner', text || '[sent a file]', message.message_id, null, sent),
      dropPending(env, chat.id),
    ]);
    return 200;
  }

  const row = await insertMessage(
    env, chat.id, name, 'contact', text || '[sent a file]', message.message_id, 'new', sent,
  ).first<{ id: number; status: string }>();
  if (!row) throw new Error('The message was not saved.');
  if (row.status !== 'new') return 200; // a repeat
  // Several messages in a row get one answer, to the newest. The others are in its history.
  await dropPending(env, chat.id, row.id).run();

  // The pause counts from when the owner really wrote, not from when that message reached us.
  const recent = await env.DB.prepare(
    `SELECT COUNT(CASE WHEN role = 'owner' AND created_at > ?2 THEN 1 END) AS from_owner,
            COUNT(CASE WHEN role = 'contact' AND created_at > ?3 THEN 1 END) AS from_contact
     FROM contact_messages WHERE chat_id = ?1`,
  )
    .bind(chat.id, Date.now() - Number(env.QUIET_MINUTES) * 60_000, sent - HOUR)
    .first<{ from_owner: number; from_contact: number }>();
  if (!text || recent?.from_owner || (recent?.from_contact ?? 0) > Number(env.HOURLY_LIMIT)) {
    await setStatus(env, row.id, 'skipped');
    return 200;
  }

  const { results } = await env.DB.prepare(
    'SELECT role, text, created_at FROM contact_messages WHERE chat_id = ? AND id < ? ORDER BY id DESC LIMIT ?',
  )
    .bind(chat.id, row.id, Number(env.HISTORY_LIMIT))
    .all<{ role: 'contact' | 'owner' | 'assistant'; text: string; created_at: number }>();

  const result = await forwardToOpenBot(env, updateId, {
    type: 'telegram.contact_message',
    data: {
      reply_token: await makeReplyToken(env, row.id, 'contact'),
      contact: { name },
      history: toHistory(results),
      message: text,
      sent_at: new Date(sent).toISOString(),
    },
  });
  // The contact hears nothing about a problem: this is the owner's personal chat.
  if (result === 'retry') return 503;
  // Only from 'new': a fast answer, or the owner, can have changed the status in the meantime.
  await env.DB.prepare(`UPDATE contact_messages SET status = ? WHERE id = ? AND status = 'new'`)
    .bind(result === 'accepted' ? 'forwarded' : 'failed', row.id)
    .run();
  if (result === 'rejected') {
    await tell(env, connection.user_chat_id, `I cannot answer ${name}: OpenBot refused the message. Check its signing secret.`);
  }
  return 200;
}

async function onButton(env: Env, query: CallbackQuery): Promise<void> {
  const match = /^(send|skip):([0-9]+)$/.exec(query.data ?? '');
  const answer = (text?: string, alert = false) =>
    call(env, 'answerCallbackQuery', { callback_query_id: query.id, text, show_alert: alert }).catch((error) =>
      console.error('Button not answered:', error),
    );
  if (!match || !isOwner(env, query.from.id)) return void (await answer());

  const id = Number(match[2]);
  const send = match[1] === 'send';
  // Changes the status first, so a double press cannot send twice.
  const row = await env.DB.prepare(
    `UPDATE contact_messages SET status = ? WHERE id = ? AND status = 'drafted' RETURNING chat_id, contact_name, draft`,
  )
    .bind(send ? 'answered' : 'skipped', id)
    .first<{ chat_id: number; contact_name: string; draft: string }>();
  if (!row) return void (await answer('This one is already done.'));

  if (send) {
    try {
      const connection = await currentConnection(env);
      if (!connection?.can_reply) throw new Error('I am not connected to your account, or may not reply.');
      await sendAsOwner(env, connection, row.chat_id, row.contact_name, row.draft);
    } catch (error) {
      await setStatus(env, id, 'drafted');
      return void (await answer(`Not sent. ${errorText(error)}`.slice(0, 200), true));
    }
  }
  const label = send ? '✓ Sent' : 'Skipped';
  await answer(label);
  if (query.message) {
    await call(env, 'editMessageReplyMarkup', {
      chat_id: query.message.chat.id,
      message_id: query.message.message_id,
      reply_markup: { inline_keyboard: [[{ text: label, callback_data: 'done' }]] },
    }).catch((error) => console.error('Buttons not updated:', error));
  }
}

/** /auto, /draft and /forgetcontacts. Returns false when the command is not one of them. */
export async function handleOwnerCommand(env: Env, chatId: number, text: string): Promise<boolean> {
  const [command, argument] = text.split(/\s+/);
  if (command === '/auto' || command === '/draft') {
    const mode = command === '/auto' ? 'auto' : 'draft';
    const { meta } = await env.DB.prepare('UPDATE connections SET mode = ? WHERE user_id = ? AND is_enabled = 1')
      .bind(mode, env.OWNER_ID)
      .run();
    await tell(env, chatId, meta.changes ? MODE_TEXT[mode] : 'I am not connected to your account yet.');
    return true;
  }
  if (command === '/forgetcontacts') {
    await env.DB.prepare('DELETE FROM contact_messages').run();
    await tell(env, chatId, 'Done. I erased all saved chats with your contacts from the bot database.');
    return true;
  }
  // The "Manage Bot" link in a chat opens the bot with this text.
  if (command === '/start' && argument?.startsWith('bizChat')) {
    const connection = await currentConnection(env);
    await tell(env, chatId, connection ? `${MODE_TEXT[connection.mode]}\n\n${PRIVACY_TEXT}` : 'I am not connected to your account.');
    return true;
  }
  return false;
}

/** Runs once a day. */
export async function deleteOldMessages(env: Env): Promise<void> {
  await env.DB.prepare('DELETE FROM contact_messages WHERE created_at < ?').bind(Date.now() - KEEP_DAYS * DAY).run();
}

// --- The answer from OpenBot ---

/** { reply_token, text } suggests an answer. { reply_token, skip: true, note? } means that none should go out. */
export async function handleContactReply(env: Env, messageId: number, body: Record<string, unknown>): Promise<Result> {
  const { skip, note } = body;
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (skip !== true && (!text || text.length > MAX_ANSWER)) {
    return fail(400, `"text" must have 1 to ${MAX_ANSWER} characters, or use "skip": true.`);
  }
  if (note !== undefined && (typeof note !== 'string' || note.length > 500)) {
    return fail(400, '"note" must be a text of at most 500 characters.');
  }

  const connection = await currentConnection(env);
  if (!connection?.can_reply) return fail(409, 'The bot is not connected to the account, or may not reply.');

  const written = await env.DB.prepare('SELECT created_at FROM contact_messages WHERE id = ?')
    .bind(messageId)
    .first<number>('created_at');
  const age = Date.now() - (written ?? 0);
  // An old message, such as "are you free today?" from yesterday, never gets an automatic answer.
  const late = age > Number(env.LATE_HOURS) * HOUR;
  // Telegram allows an answer only within 24 hours.
  const expired = age > DAY;
  const next = skip === true || expired ? 'skipped' : connection.mode === 'auto' && !late ? 'answered' : 'drafted';
  const row = await env.DB.prepare(
    `UPDATE contact_messages SET status = ?, draft = ?
     WHERE id = ? AND role = 'contact' AND status IN ('new', 'forwarded')
     RETURNING chat_id, contact_name, text`,
  )
    .bind(next, next === 'drafted' ? text : null, messageId)
    .first<{ chat_id: number; contact_name: string; text: string }>();
  if (!row) return fail(409, 'This message no longer needs an answer.');

  const question = row.text.length > 300 ? `${row.text.slice(0, 300)}...` : row.text;
  const when = late ? ` ${Math.round(age / HOUR)} hours ago` : '';
  const header = `${row.contact_name.slice(0, 100)} wrote${when}:\n${question}`;
  try {
    if (skip === true) {
      if (note) await sendMessage(env, connection.user_chat_id, `${header}\n\nI did not answer: ${note}`);
    } else if (expired) {
      const why = 'It is older than 24 hours, so Telegram does not let me answer.';
      await sendMessage(env, connection.user_chat_id, `${header}\n\n${why} My suggestion:\n${text}`);
    } else if (next === 'answered') {
      await sendAsOwner(env, connection, row.chat_id, row.contact_name, text);
    } else {
      const why = connection.mode === 'auto' ? 'This message is old, so I did not answer by myself. ' : '';
      await sendMessage(env, connection.user_chat_id, `${header}\n\n${why}My suggestion:\n${text}`, {
        reply_markup: {
          inline_keyboard: [
            [
              { text: 'Send', callback_data: `send:${messageId}` },
              { text: 'Skip', callback_data: `skip:${messageId}` },
            ],
          ],
        },
      });
    }
  } catch (error) {
    await setStatus(env, messageId, 'forwarded');
    return fail(502, errorText(error));
  }
  return { status: 200, body: { ok: true, result: next } };
}

// --- Helpers ---

const fail = (status: number, error: string): Result => ({ status, body: { ok: false, error } });
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function sendAsOwner(env: Env, connection: Connection, chatId: number, name: string, text: string): Promise<void> {
  const sent = await sendMessage(env, chatId, text, { business_connection_id: connection.id });
  // From here the message is out, so a database problem must not make anyone send it again.
  await insertMessage(env, chatId, name, 'assistant', text, sent.message_id, null, Date.now())
    .run()
    .catch((error) => console.error('Answer not saved:', error));
}

function insertMessage(
  env: Env,
  chatId: number,
  name: string,
  role: 'contact' | 'owner' | 'assistant',
  text: string,
  telegramMessageId: number,
  status: 'new' | null,
  createdAt: number,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO contact_messages (chat_id, contact_name, role, text, telegram_message_id, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (chat_id, telegram_message_id) DO UPDATE SET
       -- Telegram can also report the bot's own answer as a message from the owner, before or after we save it.
       role = CASE WHEN role = 'assistant' THEN role ELSE excluded.role END
     RETURNING id, status`,
  ).bind(chatId, name, role, text, telegramMessageId, status, createdAt);
}

/** Cancels answers that are still on their way. A draft that the owner already sees stays. */
function dropPending(env: Env, chatId: number, beforeId = Number.MAX_SAFE_INTEGER): D1PreparedStatement {
  return env.DB.prepare(
    `UPDATE contact_messages SET status = 'skipped' WHERE chat_id = ? AND id < ? AND status IN ('new', 'forwarded')`,
  ).bind(chatId, beforeId);
}

async function setStatus(env: Env, id: number, status: 'forwarded' | 'skipped' | 'drafted'): Promise<void> {
  await env.DB.prepare('UPDATE contact_messages SET status = ? WHERE id = ?').bind(status, id).run();
}

async function saveConnection(env: Env, connection: BusinessConnection): Promise<Connection> {
  const row = await env.DB.prepare(
    `INSERT INTO connections (id, user_id, user_chat_id, can_reply, is_enabled, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       can_reply = excluded.can_reply, is_enabled = excluded.is_enabled, updated_at = excluded.updated_at
     RETURNING *`,
  )
    .bind(
      connection.id,
      connection.user.id,
      connection.user_chat_id,
      connection.rights?.can_reply ? 1 : 0,
      connection.is_enabled ? 1 : 0,
      Date.now(),
    )
    .first<Connection>();
  if (!row) throw new Error('The connection was not saved.');
  return row;
}

/** The connection that an update came through, or null when it is not an active one of the owner. */
async function ownerConnection(env: Env, id: string | undefined): Promise<Connection | null> {
  if (!id) return null;
  const connection =
    (await env.DB.prepare('SELECT * FROM connections WHERE id = ?').bind(id).first<Connection>()) ??
    // The "connected" update did not reach us, so ask Telegram.
    (await saveConnection(env, await call<BusinessConnection>(env, 'getBusinessConnection', { business_connection_id: id })));
  return connection.is_enabled && isOwner(env, connection.user_id) ? connection : null;
}

async function currentConnection(env: Env): Promise<Connection | null> {
  return env.DB.prepare('SELECT * FROM connections WHERE user_id = ? AND is_enabled = 1 ORDER BY updated_at DESC LIMIT 1')
    .bind(env.OWNER_ID)
    .first<Connection>();
}
