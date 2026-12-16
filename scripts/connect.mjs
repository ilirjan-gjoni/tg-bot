// Tells Telegram where to send the messages.
//   npm run connect -- https://tg-bot.<your-name>.workers.dev
//   npm run disconnect
// Reads the bot token from TELEGRAM_BOT_TOKEN, or asks for it. The token goes only to Telegram.
import crypto from 'node:crypto';
import readline from 'node:readline/promises';

const API = process.env.TELEGRAM_API_BASE ?? 'https://api.telegram.org';
const arg = process.argv[2];
const off = arg === '--off';

let origin;
if (!off) {
  try {
    const url = new URL(arg);
    if (url.protocol !== 'https:' && url.hostname !== '127.0.0.1') throw new Error();
    origin = url.origin;
  } catch {
    console.error('Add the address of your Worker:\n  npm run connect -- https://tg-bot.<your-name>.workers.dev');
    process.exit(1);
  }
}

let token = process.env.TELEGRAM_BOT_TOKEN?.trim();
if (!token) {
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
  token = (await prompt.question('Bot token from @BotFather: ')).trim();
  prompt.close();
}

async function call(method, payload = {}) {
  const response = await fetch(`${API}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const result = await response.json();
  if (!result.ok) {
    console.error(`Telegram refused ${method}: ${result.description}`);
    process.exit(1);
  }
  return result.result;
}

if (off) {
  await call('deleteWebhook');
  console.log('Disconnected. Telegram no longer sends messages to the Worker.');
} else {
  // The same value as telegramWebhookSecret() in src/crypto.ts.
  const secret = crypto.createHmac('sha256', token).update('telegram-webhook').digest('hex');
  // The Worker accepts this only when it has the same bot token. So the live bot cannot move to the test Worker.
  const check = await fetch(`${origin}/telegram`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
    body: JSON.stringify({ update_id: 0 }),
  }).catch(() => null);
  if (!check?.ok) {
    console.error(
      check?.status === 401
        ? 'Nothing changed: this Worker has the token of another bot.'
        : `Nothing changed: the Worker does not work yet (${check ? `status ${check.status}` : 'no answer'}).`,
    );
    process.exit(1);
  }
  await call('setWebhook', {
    url: `${origin}/telegram`,
    secret_token: secret,
    allowed_updates: [
      'message',
      'callback_query',
      'business_connection',
      'business_message',
      'edited_business_message',
      'deleted_business_messages',
    ],
  });
  await call('setMyCommands', {
    commands: [
      { command: 'start', description: 'Start the bot' },
      { command: 'forget', description: 'Erase everything saved about me' },
    ],
  });
  const bot = await call('getMe');
  const info = await call('getWebhookInfo');
  console.log(`Connected: @${bot.username} -> ${info.url}`);
  if (!bot.can_connect_to_business) {
    console.log('Secretary Mode is off, so this bot cannot join an account. Turn it on in @BotFather -> Bot Settings.');
  }
  if (info.last_error_message) console.log(`Last error Telegram saw: ${info.last_error_message}`);
}
