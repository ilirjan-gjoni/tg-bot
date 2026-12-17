import { hmacHex } from './crypto';
import type { HistoryItem } from './db';
import type { Env } from './env';

interface EventBase<Role> {
  /** Send this back to POST /reply with the answer. */
  reply_token: string;
  history: HistoryItem<Role>[];
  message: string;
  /** When the person wrote it. "occurredAt" is when it was passed on, which can be many hours later. */
  sent_at: string;
}

/** Someone wrote to the bot. */
export interface BotMessageEvent extends EventBase<'user' | 'assistant'> {
  user: { id: number; name: string; username: string | null; language: string | null };
  memory: string;
}

/** Someone wrote to the owner's own Telegram account. */
export interface ContactMessageEvent extends EventBase<'contact' | 'owner' | 'assistant'> {
  contact: { name: string };
}

export type OpenBotEvent =
  | { type: 'telegram.message'; data: BotMessageEvent }
  | { type: 'telegram.contact_message'; data: ContactMessageEvent };

/**
 * accepted: OpenBot has the message.
 * retry: OpenBot is offline or busy, so the same request can work later.
 * rejected: the URL or the signing secret is wrong, so a retry cannot help.
 */
export type ForwardResult = 'accepted' | 'retry' | 'rejected';

export async function forwardToOpenBot(env: Env, updateId: number, event: OpenBotEvent): Promise<ForwardResult> {
  const body = JSON.stringify({
    type: event.type,
    occurredAt: new Date().toISOString(),
    data: event.data,
  });
  const timestamp = Math.floor(Date.now() / 1000);
  // The same update always has the same id, so OpenBot ignores a repeat.
  const deliveryId = `tg-${updateId}`;
  const signature = await hmacHex(env.OPENBOT_WEBHOOK_SECRET, `${timestamp}.${deliveryId}.${body}`);

  let status: number;
  try {
    const response = await fetch(env.OPENBOT_WEBHOOK_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-openbot-timestamp': String(timestamp),
        'x-openbot-delivery-id': deliveryId,
        'x-openbot-signature': `sha256=${signature}`,
      },
      body,
      signal: AbortSignal.timeout(15_000),
    });
    status = response.status;
    await response.body?.cancel();
  } catch (error) {
    console.error('OpenBot did not answer:', error);
    return 'retry';
  }

  if (status === 200 || status === 202) return 'accepted';
  console.error(`OpenBot answered with status ${status}`);
  return status >= 500 || status === 408 || status === 429 ? 'retry' : 'rejected';
}
