export interface Env {
  DB: D1Database;
  TELEGRAM_BOT_TOKEN: string;
  OPENBOT_WEBHOOK_SECRET: string;
  OPENBOT_WEBHOOK_URL: string;
  HISTORY_LIMIT: string;
  HOURLY_LIMIT: string;
  /** Telegram user ID of the only account that can use Chat Automation. */
  OWNER_ID: string;
  /** After the owner writes in a chat, the bot stays out of it for this long. */
  QUIET_MINUTES: string;
  /** In auto mode, an answer to a message older than this goes to the owner first. */
  LATE_HOURS: string;
  /** Only the local test sets this. */
  TELEGRAM_API_BASE?: string;
}
