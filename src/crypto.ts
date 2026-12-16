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

/** A reply token allows one answer to one message, and nothing else. */
export async function makeReplyToken(env: Env, messageId: number): Promise<string> {
  return `${messageId}.${await hmacHex(env.TELEGRAM_BOT_TOKEN, `reply:${messageId}`)}`;
}

/** Returns the message id, or null when the token is not valid. */
export async function readReplyToken(env: Env, token: string): Promise<number | null> {
  const id = /^([1-9][0-9]{0,14})\.[0-9a-f]{64}$/.exec(token)?.[1];
  if (!id) return null;
  return safeEqual(token, await makeReplyToken(env, Number(id))) ? Number(id) : null;
}
