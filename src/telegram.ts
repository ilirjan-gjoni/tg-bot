import type { Env } from './env';

export interface TelegramUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    from?: TelegramUser;
    chat: { id: number; type: 'private' | 'group' | 'supergroup' | 'channel' };
    text?: string;
    caption?: string;
  };
}

/** Telegram allows 4096 characters per message. */
const MAX_PART = 4000;

async function call(env: Env, method: string, payload: object): Promise<void> {
  const base = env.TELEGRAM_API_BASE ?? 'https://api.telegram.org';
  const response = await fetch(`${base}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });
  const result = await response.json<{ ok: boolean; description?: string }>();
  if (!result.ok) throw new Error(`Telegram ${method}: ${result.description ?? response.status}`);
}

export function sendMessage(env: Env, chatId: number, text: string): Promise<void> {
  return call(env, 'sendMessage', { chat_id: chatId, text });
}

export function sendTyping(env: Env, chatId: number): Promise<void> {
  return call(env, 'sendChatAction', { chat_id: chatId, action: 'typing' });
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
