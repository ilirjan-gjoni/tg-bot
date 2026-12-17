import type { Env } from './env';

export interface TelegramUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export interface TelegramChat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel';
  first_name?: string;
  last_name?: string;
  username?: string;
}

export interface TelegramMessage {
  message_id: number;
  /** When it was sent, in Unix seconds. It can reach us much later, see sentAt(). */
  date: number;
  from?: TelegramUser;
  chat: TelegramChat;
  text?: string;
  caption?: string;
  business_connection_id?: string;
  /** Set when a bot sent the message for the owner. */
  sender_business_bot?: TelegramUser;
  /** Set for automatic greeting, away and scheduled messages. */
  is_from_offline?: true;
}

export interface BusinessConnection {
  id: string;
  user: TelegramUser;
  user_chat_id: number;
  rights?: { can_reply?: true };
  is_enabled: boolean;
}

export interface CallbackQuery {
  id: string;
  from: TelegramUser;
  message?: { message_id: number; chat: TelegramChat };
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: CallbackQuery;
  business_connection?: BusinessConnection;
  business_message?: TelegramMessage;
  edited_business_message?: TelegramMessage;
  deleted_business_messages?: { business_connection_id: string; chat: TelegramChat; message_ids: number[] };
}

/** Telegram allows 4096 characters per message. */
const MAX_PART = 4000;

export async function call<T = true>(env: Env, method: string, payload: object): Promise<T> {
  const base = env.TELEGRAM_API_BASE ?? 'https://api.telegram.org';
  const response = await fetch(`${base}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });
  const result = await response.json<{ ok: boolean; result: T; description?: string }>();
  if (!result.ok) throw new Error(`Telegram ${method}: ${result.description ?? response.status}`);
  return result.result;
}

export function sendMessage(env: Env, chatId: number, text: string, options: object = {}) {
  return call<{ message_id: number }>(env, 'sendMessage', { chat_id: chatId, text, ...options });
}

export function sendTyping(env: Env, chatId: number) {
  return call(env, 'sendChatAction', { chat_id: chatId, action: 'typing' });
}

/**
 * When the person sent the message, in milliseconds. Not the same as "now": while OpenBot is off,
 * Telegram keeps the messages of a chat and delivers them together when it is back.
 */
export const sentAt = (message: TelegramMessage) => Math.min(message.date * 1000, Date.now());

/** The text of a message, or '' when there is none to read. */
export function readText(message: TelegramMessage): string {
  return message.text?.trim() || (message.caption ? `[sent a file you cannot see] ${message.caption}` : '');
}

/** Cuts a long text into parts, at a line break or a space when there is a good one. */
export function splitText(text: string): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > MAX_PART) {
    const window = rest.slice(0, MAX_PART);
    let cut = window.lastIndexOf('\n');
    if (cut < MAX_PART / 2) cut = window.lastIndexOf(' ');
    if (cut < MAX_PART / 2) {
      // No good place: cut hard, but never through the middle of an emoji.
      const last = window.charCodeAt(MAX_PART - 1);
      cut = last >= 0xd800 && last <= 0xdbff ? MAX_PART - 1 : MAX_PART;
    }
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}
