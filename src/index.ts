// Telegram -> this Worker (saves to the database) -> OpenBot -> POST /reply -> Telegram
// This file: people who write to the bot. contacts.ts: people who write to the owner's own account.
import { deleteOldMessages, handleContactReply, handleContactUpdate, handleOwnerCommand, isOwner } from './contacts';
import { makeReplyToken, readReplyToken, safeEqual, telegramWebhookSecret } from './crypto';
import * as db from './db';
import type { Env } from './env';
import { forwardToOpenBot } from './openbot';
import { readText, sendMessage, sendTyping, sentAt, splitText, type TelegramUpdate } from './telegram';

const MAX_REPLY = 20_000;
const MAX_MEMORY = 2_000;

const TEXTS = {
  welcome:
    'Hi! Send me a question and I will answer it here.\n\n' +
    'I save our chat so I can remember it. Send /forget to erase everything I saved about you.',
  forgotten: 'Done. I erased our chat and my notes about you from the bot database.',
  textOnly: 'I can only read text for now. Please write your question as a message.',
  tooMany: 'That is a lot of messages. Please take a short break and try again in an hour.',
  offline: 'I am offline at the moment. I saved your message and will answer when I am back.',
  broken: 'Something is wrong on my side, so I cannot answer right now. Please try again later.',
};

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);
    try {
      if (request.method === 'POST' && pathname === '/telegram') return await handleTelegram(request, env, ctx);
      if (request.method === 'POST' && pathname === '/reply') return await handleReply(request, env);
      if (request.method === 'GET' && pathname === '/') return new Response('Bot is running.');
      return json({ ok: false, error: 'Not found' }, 404);
    } catch (error) {
      // Telegram sends the update again after a 500.
      console.error(error);
      return json({ ok: false, error: 'Internal error' }, 500);
    }
  },

  async scheduled(_event, env): Promise<void> {
    await deleteOldMessages(env);
  },
} satisfies ExportedHandler<Env>;

/** A new message from Telegram. Status 200 means "done"; any error status means "send it again later". */
async function handleTelegram(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const secret = request.headers.get('x-telegram-bot-api-secret-token') ?? '';
  if (!safeEqual(secret, await telegramWebhookSecret(env))) return json({ ok: false, error: 'Unauthorized' }, 401);

  const update = await request.json<TelegramUpdate>();
  if (!update.message) {
    const status = await handleContactUpdate(update, env);
    return json({ ok: status === 200 }, status);
  }
  const message = update.message;
  const from = message.from;
  // Private chats only: in a group, one person's saved chats could show up in front of others.
  if (!from || from.is_bot || message.chat.type !== 'private') return json({ ok: true });

  const notify = (text: string) =>
    sendMessage(env, from.id, text).catch((error) => console.error('Notice not sent:', error));

  const text = readText(message);
  if (isOwner(env, from.id) && (await handleOwnerCommand(env, from.id, text))) return json({ ok: true });
  const command = text.split(/\s/, 1)[0];

  if (command === '/forget') {
    await db.forgetUser(env.DB, from.id);
    await notify(TEXTS.forgotten);
    return json({ ok: true });
  }

  const memory = await db.saveUser(env.DB, from);
  if (command === '/start' || !text) {
    await notify(text ? TEXTS.welcome : TEXTS.textOnly);
    return json({ ok: true });
  }

  let saved = await db.findByUpdate(env.DB, update.update_id);
  if (!saved) {
    if ((await db.countLastHour(env.DB, from.id, sentAt(message))) >= Number(env.HOURLY_LIMIT)) {
      await notify(TEXTS.tooMany);
      return json({ ok: true });
    }
    saved = await db.saveUserMessage(env.DB, from.id, update.update_id, text, sentAt(message));
  }
  if (saved.status !== 'new' && saved.status !== 'waiting') return json({ ok: true }); // a repeat

  ctx.waitUntil(sendTyping(env, from.id).catch(() => {}));

  const result = await forwardToOpenBot(env, update.update_id, {
    type: 'telegram.message',
    data: {
      reply_token: await makeReplyToken(env, saved.id),
      user: {
        id: from.id,
        name: [from.first_name, from.last_name].filter(Boolean).join(' '),
        username: from.username ?? null,
        language: from.language_code ?? null,
      },
      memory,
      history: await db.getHistory(env.DB, from.id, saved.id, Number(env.HISTORY_LIMIT)),
      message: text,
      sent_at: new Date(sentAt(message)).toISOString(),
    },
  });

  if (result === 'accepted') {
    await db.setStatus(env.DB, saved.id, 'forwarded');
    return json({ ok: true });
  }
  if (result === 'rejected') {
    await db.setStatus(env.DB, saved.id, 'failed');
    await notify(TEXTS.broken);
    return json({ ok: true });
  }
  // Say "offline" once, then let Telegram try again until OpenBot is back.
  if (saved.status === 'new') {
    await db.setStatus(env.DB, saved.id, 'waiting');
    await notify(TEXTS.offline);
  }
  return json({ ok: false, error: 'OpenBot is offline' }, 503);
}

/** An answer from OpenBot: { reply_token, text, memory? } */
async function handleReply(request: Request, env: Env): Promise<Response> {
  const body = await request.json<Record<string, unknown> | null>().catch(() => null);
  const { reply_token: token, text, memory } = body ?? {};
  const target = typeof token === 'string' ? await readReplyToken(env, token) : null;
  if (!body || !target) return json({ ok: false, error: 'The reply_token is not valid.' }, 401);
  if (target.kind === 'contact') {
    const result = await handleContactReply(env, target.id, body);
    return json(result.body, result.status);
  }
  const messageId = target.id;

  if (typeof text !== 'string' || !text.trim() || text.length > MAX_REPLY) {
    return json({ ok: false, error: `"text" must have 1 to ${MAX_REPLY} characters.` }, 400);
  }
  if (memory !== undefined && (typeof memory !== 'string' || memory.length > MAX_MEMORY)) {
    return json({ ok: false, error: `"memory" must be a text of at most ${MAX_MEMORY} characters.` }, 400);
  }

  const claim = await db.claimForReply(env.DB, messageId);
  if (claim === 'answered') return json({ ok: false, error: 'This message already has an answer.' }, 409);
  if (claim === 'missing') return json({ ok: false, error: 'This message was erased or is too old.' }, 404);

  const parts = splitText(text);
  let sent = 0;
  let problem: string | undefined;
  try {
    for (const part of parts) {
      await sendMessage(env, claim.userId, part);
      sent++;
    }
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error);
    console.error('Answer not sent:', problem);
  }

  if (sent === 0) {
    await db.releaseClaim(env.DB, messageId);
    return json({ ok: false, error: problem }, 502);
  }
  await db.saveReply(env.DB, claim.userId, messageId, parts.slice(0, sent).join('\n'), memory?.trim());
  return json({ ok: sent === parts.length, sent_parts: sent, total_parts: parts.length, error: problem });
}

function json(data: object, status = 200): Response {
  return Response.json(data, { status });
}
