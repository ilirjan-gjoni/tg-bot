import type { Env } from './env';

const encoder = new TextEncoder();

export async function hmacHex(key: string, text: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(text));
  return [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Compares without leaking, through timing, how much of the value was right. */
export function safeEqual(a: string, b: string): boolean {
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  return left.byteLength === right.byteLength && crypto.subtle.timingSafeEqual(left, right);
}

/**
 * Telegram sends this value with each update, which proves the update is from Telegram.
 * scripts/connect.mjs makes the same value, so there is no extra secret to manage.
 */
export function telegramWebhookSecret(env: Env): Promise<string> {
  return hmacHex(env.TELEGRAM_BOT_TOKEN, 'telegram-webhook');
}

/** bot: a message to the bot itself. contact: a message to the owner's own account. */
export type ReplyKind = 'bot' | 'contact';

/** A reply token allows one answer to one message, and nothing else. */
export async function makeReplyToken(env: Env, messageId: number, kind: ReplyKind = 'bot'): Promise<string> {
  const id = kind === 'contact' ? `c${messageId}` : `${messageId}`;
  return `${id}.${await hmacHex(env.TELEGRAM_BOT_TOKEN, `reply:${id}`)}`;
}

/** Returns what the token is for, or null when it is not valid. */
export async function readReplyToken(env: Env, token: string): Promise<{ kind: ReplyKind; id: number } | null> {
  const match = /^(c?)([1-9][0-9]{0,14})\.[0-9a-f]{64}$/.exec(token);
  if (!match) return null;
  const kind = match[1] ? 'contact' : 'bot';
  const id = Number(match[2]);
  return safeEqual(token, await makeReplyToken(env, id, kind)) ? { kind, id } : null;
}
