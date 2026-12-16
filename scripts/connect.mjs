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
    if (url.protocol !== 'https:') throw new Error();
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
  await call('setWebhook', {
    url: `${origin}/telegram`,
    // The same value as telegramWebhookSecret() in src/crypto.ts.
    secret_token: crypto.createHmac('sha256', token).update('telegram-webhook').digest('hex'),
    allowed_updates: ['message'],
  });
  await call('setMyCommands', {
    commands: [
      { command: 'start', description: 'Start the bot' },
      { command: 'forget', description: 'Erase everything saved about me' },
    ],
  });
  const info = await call('getWebhookInfo');
  console.log(`Connected: ${info.url}`);
  if (info.last_error_message) console.log(`Last error Telegram saw: ${info.last_error_message}`);
}
