export interface Env {
  DB: D1Database;
  TELEGRAM_BOT_TOKEN: string;
  OPENBOT_WEBHOOK_SECRET: string;
  OPENBOT_WEBHOOK_URL: string;
  HISTORY_LIMIT: string;
  HOURLY_LIMIT: string;
  /** Only the local test sets this. */
  TELEGRAM_API_BASE?: string;
}
