// Runs the real Worker on this computer against a fake Telegram and a fake OpenBot.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const wrangler = path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const config = path.join(root, 'test', 'wrangler.jsonc');
const state = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-bot-test-'));
const worker = 'http://127.0.0.1:8798';

// --- Fake Telegram and fake OpenBot ---
const sent = []; // messages the "person" receives
const events = []; // events OpenBot accepts
let webhook; // what connect.mjs registers
let openbotStatus = 202;
let telegramDown = false;

const fake = http.createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  const answer = (status, data) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(data));
  };
  if (request.url === '/openbot') {
    const h = request.headers;
    const expected = crypto
      .createHmac('sha256', 'fake-signing-secret')
      .update(`${h['x-openbot-timestamp']}.${h['x-openbot-delivery-id']}.${body}`)
      .digest('hex');
    assert.equal(h['x-openbot-signature'], `sha256=${expected}`, 'signature');
    if (openbotStatus === 202) events.push({ id: h['x-openbot-delivery-id'], ...JSON.parse(body) });
    return answer(openbotStatus, {});
  }
  const method = request.url.split('/').pop();
  const data = JSON.parse(body || '{}');
  if (method === 'sendMessage') {
    if (telegramDown) return answer(403, { ok: false, description: 'Forbidden: bot was blocked by the user' });
    sent.push(data);
  }
  if (method === 'setWebhook') webhook = data;
  answer(200, { ok: true, result: method === 'getWebhookInfo' ? { url: webhook?.url } : true });
});
await new Promise((resolve) => fake.listen(8799, '127.0.0.1', resolve));

// --- The Worker ---
execFileSync(
  process.execPath,
  [wrangler, 'd1', 'migrations', 'apply', 'DB', '--local', '-c', config, '--persist-to', state],
  { cwd: root, stdio: 'pipe' },
);
const dev = spawn(
  process.execPath,
  [wrangler, 'dev', '-c', config, '--port', '8798', '--ip', '127.0.0.1', '--persist-to', state, '--show-interactive-dev-session=false'],
  { cwd: root, stdio: 'pipe' },
);
let devLog = '';
dev.stdout.on('data', (chunk) => (devLog += chunk));
dev.stderr.on('data', (chunk) => (devLog += chunk));

async function stop() {
  const exited = dev.exitCode !== null ? null : new Promise((resolve) => dev.once('exit', resolve));
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/pid', String(dev.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {}
  } else dev.kill();
  await exited;
  fake.close();
  // Windows can hold the database files for a moment after the Worker stops.
  for (let i = 0; i < 20; i++) {
    try {
      return fs.rmSync(state, { recursive: true, force: true });
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  console.warn(`Could not delete the temporary folder ${state}`);
}

// --- Helpers ---
let nextUpdate = 1000;
const ana = { id: 1, is_bot: false, first_name: 'Ana', last_name: 'Test', username: 'ana', language_code: 'en' };
const ben = { id: 2, is_bot: false, first_name: 'Ben' };

const post = (route, body, headers = {}) =>
  fetch(worker + route, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

async function says(from, text, { updateId = nextUpdate++, secret = webhook.secret_token, type = 'private', extra = {} } = {}) {
  const message = { message_id: updateId, from, chat: { id: from.id, type }, text, ...extra };
  const response = await post('/telegram', { update_id: updateId, message }, { 'x-telegram-bot-api-secret-token': secret });
  return response.status;
}
const reply = async (event, text, more = {}) => {
  const response = await post('/reply', { reply_token: event.data.reply_token, text, ...more });
  return { status: response.status, ...(await response.json()) };
};

const tests = {
  async 'connect script registers the Worker'() {
    await promisify(execFile)(process.execPath, [path.join(root, 'scripts', 'connect.mjs'), 'https://example.workers.dev'], {
      env: { ...process.env, TELEGRAM_BOT_TOKEN: '111:FAKE', TELEGRAM_API_BASE: 'http://127.0.0.1:8799' },
    });
    assert.equal(webhook.url, 'https://example.workers.dev/telegram');
  },
  async 'refuses updates that are not from Telegram'() {
    assert.equal(await says(ana, 'hi', { secret: 'wrong' }), 401);
    assert.equal(events.length, 0);
  },
  async '/start sends a welcome and does not use OpenBot'() {
    assert.equal(await says(ana, '/start'), 200);
    assert.match(sent.at(-1).text, /\/forget/);
    assert.equal(events.length, 0);
  },
  async 'a message reaches OpenBot and the answer reaches the person'() {
    assert.equal(await says(ana, 'My router is a MikroTik'), 200);
    const event = events.at(-1);
    assert.equal(event.type, 'telegram.message');
    assert.equal(event.data.message, 'My router is a MikroTik');
    assert.deepEqual(event.data.user, { id: 1, name: 'Ana Test', username: 'ana', language: 'en' });
    assert.deepEqual(event.data.history, []);
    const result = await reply(event, 'Nice router!', { memory: 'Has a MikroTik router.' });
    assert.equal(result.ok, true);
    assert.deepEqual(sent.at(-1), { chat_id: 1, text: 'Nice router!' });
  },
  async 'one message gets only one answer'() {
    const before = sent.length;
    assert.equal((await reply(events.at(-1), 'Again')).status, 409);
    assert.equal(sent.length, before);
  },
  async 'the next message carries the past chat and the notes'() {
    await says(ana, 'Which router do I have?');
    const { history, memory } = events.at(-1).data;
    assert.deepEqual(history.map((m) => [m.role, m.text]), [
      ['user', 'My router is a MikroTik'],
      ['assistant', 'Nice router!'],
    ]);
    assert.equal(memory, 'Has a MikroTik router.');
  },
  async 'two answers at the same time: only one goes out'() {
    const before = sent.length;
    const results = await Promise.all([reply(events.at(-1), 'A'), reply(events.at(-1), 'B')]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    assert.equal(sent.length, before + 1);
  },
  async 'people do not see each other'() {
    await says(ben, 'Hello');
    const { history, memory } = events.at(-1).data;
    assert.deepEqual(history, []);
    assert.equal(memory, '');
  },
  async 'a forged reply token is refused'() {
    const [id, signature] = events.at(-1).data.reply_token.split('.');
    for (const token of [`${Number(id) - 1}.${signature}`, `${id}.${'0'.repeat(64)}`, 'x', undefined]) {
      assert.equal((await post('/reply', { reply_token: token, text: 'spam' })).status, 401);
    }
  },
  async 'a repeated update is not handled twice'() {
    const before = events.length;
    assert.equal(await says(ben, 'Hello', { updateId: nextUpdate - 1 }), 200);
    assert.equal(events.length, before);
  },
  async 'a failed send can be tried again'() {
    telegramDown = true;
    const failed = await reply(events.at(-1), 'Hi Ben');
    telegramDown = false;
    assert.equal(failed.status, 502);
    assert.match(failed.error, /blocked/);
    assert.equal((await reply(events.at(-1), 'Hi Ben')).ok, true);
  },
  async 'a long answer is cut into parts and nothing is lost'() {
    await says(ben, 'Tell me a lot');
    const long = Array.from({ length: 1500 }, (_, i) => `word${i}`).join(' ') + '😀'.repeat(3000);
    const before = sent.length;
    const result = await reply(events.at(-1), long);
    const parts = sent.slice(before).map((m) => m.text);
    assert.equal(result.sent_parts, parts.length);
    assert.ok(parts.length >= 4 && parts.every((p) => p.length <= 4096 && p.isWellFormed()));
    assert.equal(parts.join('').replaceAll(' ', ''), long.replaceAll(' ', ''));
  },
  async 'OpenBot offline: says so once, then a retry works'() {
    const updateId = nextUpdate++;
    const before = sent.length;
    openbotStatus = 503;
    assert.equal(await says(ben, 'Are you there?', { updateId }), 503);
    assert.equal(await says(ben, 'Are you there?', { updateId }), 503);
    assert.equal(sent.length, before + 1);
    assert.match(sent.at(-1).text, /offline/);
    openbotStatus = 202;
    assert.equal(await says(ben, 'Are you there?', { updateId }), 200);
    assert.equal(events.at(-1).id, `tg-${updateId}`);
    assert.equal((await reply(events.at(-1), 'Yes!')).ok, true);
  },
  async 'a wrong OpenBot key is reported and not repeated forever'() {
    openbotStatus = 401;
    assert.equal(await says(ben, 'Test'), 200);
    openbotStatus = 202;
    assert.match(sent.at(-1).text, /Something is wrong/);
  },
  async 'history stops at the limit'() {
    await says(ben, 'And now?');
    assert.equal(events.at(-1).data.history.length, 4);
    assert.equal(events.at(-1).data.history.at(-1).text, 'Test');
  },
  async 'the hourly limit works'() {
    await says(ben, 'six');
    const before = events.length;
    assert.equal(await says(ben, 'seven'), 200);
    assert.equal(events.length, before);
    assert.match(sent.at(-1).text, /break/);
  },
  async 'groups and stickers do not reach OpenBot'() {
    const before = events.length;
    assert.equal(await says(ana, 'hi', { type: 'group' }), 200);
    assert.equal(await says(ana, undefined, { extra: { sticker: {} } }), 200);
    assert.match(sent.at(-1).text, /only read text/);
    assert.equal(events.length, before);
  },
  async '/forget erases the person, also for an answer on its way'() {
    await says(ana, 'One more question');
    const open = events.at(-1);
    assert.equal(await says(ana, '/forget'), 200);
    assert.equal((await reply(open, 'Too late')).status, 404);
    await says(ana, 'Do you know me?');
    assert.deepEqual(events.at(-1).data.history, []);
    assert.equal(events.at(-1).data.memory, '');
    assert.equal((await reply(open, 'Too late')).status, 404);
  },
};

let failures = 0;
try {
  for (let i = 0; ; i++) {
    if (await fetch(worker).then((r) => r.ok, () => false)) break;
    if (i > 120) throw new Error('The Worker did not start.');
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  for (const [name, test] of Object.entries(tests)) {
    try {
      await test();
      console.log(`ok    ${name}`);
    } catch (error) {
      failures++;
      console.log(`FAIL  ${name}\n      ${error.message}`);
    }
  }
} catch (error) {
  failures++;
  console.error(error.message);
} finally {
  if (failures) console.log(`\n--- Worker log ---\n${devLog}`);
  await stop();
}
console.log(failures ? `\n${failures} failed` : `\nAll ${Object.keys(tests).length} passed`);
process.exit(failures ? 1 : 0);
