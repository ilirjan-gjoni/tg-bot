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
const sent = []; // messages that go out, to anyone
const calls = []; // all other requests to Telegram, as [method, data]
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
    return answer(200, { ok: true, result: { message_id: 90_000 + sent.length } });
  }
  calls.push([method, data]);
  if (method === 'setWebhook') webhook = data;
  const results = {
    getWebhookInfo: { url: webhook?.url },
    getMe: { username: 'fake_bot', can_connect_to_business: true },
    getBusinessConnection: connection('link-asked', owner),
  };
  answer(200, { ok: true, result: results[method] ?? true });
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
// Chat Automation: "owner" is OWNER_ID in test/wrangler.jsonc, and the others write to the owner's account.
const owner = { id: 500, is_bot: false, first_name: 'Olga' };
const cara = { id: 701, is_bot: false, first_name: 'Cara', last_name: 'Client' };
const dan = { id: 702, is_bot: false, first_name: 'Dan' };
const connection = (id, user, more = {}) => ({
  id,
  user,
  user_chat_id: user.id,
  date: 1,
  rights: { can_reply: true },
  is_enabled: true,
  ...more,
});

/** Telegram's "date" of a message that was sent this many minutes ago. */
const minutesAgo = (minutes) => Math.floor(Date.now() / 1000) - minutes * 60;
const hoursSince = (time) => Math.round((Date.now() - Date.parse(time)) / 3_600_000);
const post = (route, body, headers = {}) =>
  fetch(worker + route, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

async function says(from, text, { updateId = nextUpdate++, secret = webhook.secret_token, type = 'private', ago = 0, extra = {} } = {}) {
  const message = { message_id: updateId, date: minutesAgo(ago), from, chat: { id: from.id, type }, text, ...extra };
  const response = await post('/telegram', { update_id: updateId, message }, { 'x-telegram-bot-api-secret-token': secret });
  return response.status;
}
async function update(fields, updateId = nextUpdate++) {
  const response = await post('/telegram', { update_id: updateId, ...fields }, { 'x-telegram-bot-api-secret-token': webhook.secret_token });
  return response.status;
}
/** A message in the owner's own chat with "contact". */
function inChat(contact, from, text, { link = 'link-1', id = nextUpdate, updateId, ago = 0, extra = {}, edited = false } = {}) {
  const { is_bot, ...chat } = contact;
  const message = { message_id: id, date: minutesAgo(ago), business_connection_id: link, from, chat: { ...chat, type: 'private' }, text, ...extra };
  return update({ [edited ? 'edited_business_message' : 'business_message']: message }, updateId);
}
async function press(data, from = owner) {
  const query = { id: 'q', from, data, message: { message_id: 5, chat: { id: from.id, type: 'private' } } };
  assert.equal(await update({ callback_query: query }), 200);
  return calls.filter(([method]) => method === 'answerCallbackQuery').at(-1)[1].text;
}
const buttons = () => sent.at(-1).reply_markup.inline_keyboard[0].map((button) => button.callback_data);
const reply = async (event, text, more = {}) => {
  const response = await post('/reply', { reply_token: event.data.reply_token, text, ...more });
  return { status: response.status, ...(await response.json()) };
};

const tests = {
  async 'connect script registers the Worker'() {
    await promisify(execFile)(process.execPath, [path.join(root, 'scripts', 'connect.mjs'), worker], {
      env: { ...process.env, TELEGRAM_BOT_TOKEN: '111:FAKE', TELEGRAM_API_BASE: 'http://127.0.0.1:8799' },
    });
    assert.equal(webhook.url, `${worker}/telegram`);
    assert.ok(webhook.allowed_updates.includes('business_message'));
  },
  async 'connect script does not move another bot to this Worker'() {
    const before = calls.length;
    const run = promisify(execFile)(process.execPath, [path.join(root, 'scripts', 'connect.mjs'), worker], {
      env: { ...process.env, TELEGRAM_BOT_TOKEN: '222:OTHER', TELEGRAM_API_BASE: 'http://127.0.0.1:8799' },
    });
    await assert.rejects(run, /token of another bot/);
    assert.equal(calls.length, before);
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

  // --- Chat Automation ---
  async 'automation: another account gets its ID and is ignored'() {
    assert.equal(await update({ business_connection: connection('link-ana', ana) }), 200);
    assert.equal(sent.at(-1).chat_id, ana.id);
    assert.match(sent.at(-1).text, /private.*ID is 1\./);
    const before = events.length;
    assert.equal(await inChat(cara, cara, 'Hi Ana', { link: 'link-ana' }), 200);
    assert.equal(events.length, before);
  },
  async 'automation: the owner connects and starts in draft mode'() {
    await update({ business_connection: connection('link-1', owner, { rights: {} }) });
    assert.match(sent.at(-1).text, /may not reply yet/);
    await update({ business_connection: connection('link-1', owner) });
    assert.equal(sent.at(-1).chat_id, owner.id);
    assert.match(sent.at(-1).text, /Draft mode/);
  },
  async 'automation: the owner sees the draft, and the contact sees nothing'() {
    assert.equal(await inChat(cara, cara, 'Are you open on Friday?'), 200);
    const event = events.at(-1);
    assert.equal(event.type, 'telegram.contact_message');
    assert.deepEqual(event.data.contact, { name: 'Cara Client' });
    assert.equal(event.data.message, 'Are you open on Friday?');
    const before = sent.length;
    assert.equal((await reply(event, 'Yes, from nine.')).result, 'drafted');
    assert.equal(sent.length, before + 1);
    assert.equal(sent.at(-1).chat_id, owner.id);
    assert.match(sent.at(-1).text, /Cara Client wrote:\nAre you open[^]*Yes, from nine\./);
    assert.equal((await reply(event, 'Again')).status, 409);
  },
  async 'automation: only the owner can press Send, and it sends once'() {
    const [send] = buttons();
    const before = sent.length;
    await press(send, ana);
    assert.equal(sent.length, before);
    telegramDown = true;
    assert.match(await press(send), /Not sent/);
    telegramDown = false;
    await Promise.all([press(send), press(send)]);
    assert.equal(sent.length, before + 1);
    assert.deepEqual(sent.at(-1), { chat_id: cara.id, text: 'Yes, from nine.', business_connection_id: 'link-1' });
    assert.match(await press(send), /already done/);
  },
  async 'automation: the history has both sides, also when Telegram reports our own answer'() {
    const ours = 90_000 + sent.length;
    await inChat(cara, owner, 'Yes, from nine.', { id: ours, extra: { sender_business_bot: { id: 111, is_bot: true, first_name: 'Bot' } } });
    await inChat(cara, cara, 'Great, thanks');
    assert.deepEqual(events.at(-1).data.history.map((m) => [m.role, m.text]), [
      ['contact', 'Are you open on Friday?'],
      ['assistant', 'Yes, from nine.'],
    ]);
  },
  async 'automation: skip with a note tells only the owner'() {
    const before = sent.length;
    assert.equal((await reply(events.at(-1), undefined, { skip: true, note: 'Only a thank you.' })).result, 'skipped');
    assert.equal(sent.length, before + 1);
    assert.equal(sent.at(-1).chat_id, owner.id);
    assert.match(sent.at(-1).text, /Only a thank you/);
    await inChat(cara, cara, 'Bye');
    assert.equal((await reply(events.at(-1), undefined, { skip: true })).result, 'skipped');
    assert.equal(sent.length, before + 1);
  },
  async 'automation: the Skip button sends nothing'() {
    await inChat(cara, cara, 'One more thing');
    await reply(events.at(-1), 'Sure?');
    const [send, skip] = buttons();
    const before = sent.length;
    assert.equal(await press(skip), 'Skipped');
    assert.match(await press(send), /already done/);
    assert.equal(sent.length, before);
  },
  async 'automation: /auto is only for the owner'() {
    const before = events.length;
    await says(ben, '/auto');
    assert.ok(!/Automatic mode/.test(sent.at(-1).text));
    assert.equal(await says(owner, '/auto'), 200);
    assert.match(sent.at(-1).text, /Automatic mode/);
    assert.equal(events.length, before);
  },
  async 'automation: in auto mode the answer goes out at once, and only for the newest message'() {
    await inChat(dan, dan, 'Hello');
    const first = events.at(-1);
    await inChat(dan, dan, 'What does it cost?');
    const second = events.at(-1);
    assert.deepEqual(second.data.history.map((m) => m.text), ['Hello']);
    const before = sent.length;
    assert.equal((await reply(first, 'Hi')).status, 409);
    assert.equal((await reply(second, 'I will ask.')).result, 'answered');
    assert.equal(sent.length, before + 1);
    assert.deepEqual(sent.at(-1), { chat_id: dan.id, text: 'I will ask.', business_connection_id: 'link-1' });
  },
  async 'automation: edits and deletions in Telegram also change the saved chat'() {
    const id = nextUpdate;
    await inChat(dan, dan, 'My code is 1234', { id });
    await inChat(dan, dan, 'My code is hidden', { id, edited: true });
    await inChat(dan, dan, 'ok?');
    assert.equal(events.at(-1).data.history.at(-1).text, 'My code is hidden');
    const { is_bot, ...chat } = dan;
    await update({ deleted_business_messages: { business_connection_id: 'link-1', chat, message_ids: [id] } });
    await inChat(dan, dan, 'and now?');
    assert.ok(!JSON.stringify(events.at(-1).data).includes('My code'));
  },
  async 'automation: OpenBot offline: the contact hears nothing and a retry works'() {
    const updateId = nextUpdate++;
    const before = sent.length;
    openbotStatus = 503;
    assert.equal(await inChat(cara, cara, 'Still there?', { id: updateId, updateId }), 503);
    openbotStatus = 202;
    assert.equal(sent.length, before);
    assert.equal(await inChat(cara, cara, 'Still there?', { id: updateId, updateId }), 200);
    assert.equal((await reply(events.at(-1), 'Yes.')).result, 'answered');
  },
  async 'automation: when the owner answers, the bot stops and stays quiet'() {
    await inChat(dan, dan, 'Can I call you?');
    const open = events.at(-1);
    await inChat(dan, owner, 'Yes, call me');
    const before = [events.length, sent.length];
    assert.equal((await reply(open, 'No calls')).status, 409);
    assert.equal(await inChat(dan, dan, 'Calling now'), 200);
    assert.deepEqual([events.length, sent.length], before);
  },
  async 'late: after a night offline, the messages of yesterday do not silence the bot today'() {
    const fay = { id: 704, is_bot: false, first_name: 'Fay' };
    const night = { id: nextUpdate, updateId: nextUpdate++, ago: 18 * 60 };
    openbotStatus = 503;
    assert.equal(await inChat(fay, fay, 'Good', night), 503);
    openbotStatus = 202;
    // OpenBot is back: Telegram delivers everything that waited, one after the other.
    assert.equal(await inChat(fay, fay, 'Good', night), 200);
    const old = events.at(-1);
    assert.equal(old.data.message, 'Good');
    assert.equal(hoursSince(old.data.sent_at), 18);
    await inChat(fay, owner, 'Ok', { ago: 17 * 60 });
    assert.equal((await reply(old, 'Too late')).status, 409);
    await inChat(fay, fay, 'What are you doing today?');
    const { message, sent_at, history } = events.at(-1).data;
    assert.equal(message, 'What are you doing today?');
    assert.ok(Date.now() - Date.parse(sent_at) < 60_000);
    assert.deepEqual(
      history.map((m) => [m.role, m.text, hoursSince(m.at)]),
      [['contact', 'Good', 18], ['owner', 'Ok', 17]],
    );
    assert.equal((await reply(events.at(-1), 'I will ask.')).result, 'answered');
    assert.equal(sent.at(-1).chat_id, fay.id);
  },
  async 'late: the 30-minute pause counts from when the owner really wrote'() {
    const gus = { id: 705, is_bot: false, first_name: 'Gus' };
    await inChat(gus, owner, 'Hi Gus', { ago: 31 });
    await inChat(gus, gus, 'Hi, a question');
    assert.equal(events.at(-1).data.message, 'Hi, a question');
    await inChat(gus, owner, 'Sure', { ago: 20 });
    const before = events.length;
    await inChat(gus, gus, 'When?');
    assert.equal(events.length, before);
  },
  async 'late: in auto mode an old message goes to the owner first'() {
    const hal = { id: 706, is_bot: false, first_name: 'Hal' };
    await inChat(hal, hal, 'Are you free today?', { ago: 18 * 60 });
    const before = sent.length;
    assert.equal((await reply(events.at(-1), 'Not yesterday, sorry.')).result, 'drafted');
    assert.equal(sent.length, before + 1);
    assert.equal(sent.at(-1).chat_id, owner.id);
    assert.match(sent.at(-1).text, /^Hal wrote 18 hours ago:\nAre you free today\?[^]*message is old[^]*Not yesterday, sorry\.$/);
    await press(buttons()[0]);
    assert.deepEqual(sent.at(-1), { chat_id: hal.id, text: 'Not yesterday, sorry.', business_connection_id: 'link-1' });
    await inChat(hal, hal, 'Hello again', { ago: 2 * 60 });
    assert.equal((await reply(events.at(-1), 'Hello!')).result, 'answered');
    assert.equal(sent.at(-1).chat_id, hal.id);
  },
  async 'late: after 24 hours the owner still hears about it, and the contact gets nothing'() {
    const ida = { id: 707, is_bot: false, first_name: 'Ida' };
    await inChat(ida, ida, 'Can I order?', { ago: 25 * 60 });
    const before = sent.length;
    assert.equal((await reply(events.at(-1), 'Yes!')).result, 'skipped');
    assert.equal(sent.length, before + 1);
    assert.equal(sent.at(-1).chat_id, owner.id);
    assert.match(sent.at(-1).text, /^Ida wrote 25 hours ago:[^]*24 hours[^]*Yes!$/);
    assert.equal(sent.at(-1).reply_markup, undefined);
    assert.equal((await reply(events.at(-1), 'Again')).status, 409);
  },
  async 'late: people who write to the bot itself still get their answer'() {
    const jon = { id: 3, is_bot: false, first_name: 'Jon' };
    await says(jon, 'My wifi is slow', { ago: 10 * 60 });
    assert.equal(hoursSince(events.at(-1).data.sent_at), 10);
    assert.equal((await reply(events.at(-1), 'Sorry for the delay.')).ok, true);
    assert.equal(sent.at(-1).chat_id, jon.id);
    // The hourly limit (6) also counts by the time of sending.
    for (let i = 0; i < 5; i++) await says(jon, `more ${i}`, { ago: 10 * 60 });
    const before = events.length;
    await says(jon, 'one too many', { ago: 10 * 60 });
    assert.equal(events.length, before);
    assert.match(sent.at(-1).text, /break/);
    await says(jon, 'Hello today');
    assert.equal(events.at(-1).data.message, 'Hello today');
  },
  async 'automation: login codes, bots, Saved Messages, groups and stickers stay private'() {
    const before = [events.length, sent.length];
    const telegram = { id: 777000, is_bot: false, first_name: 'Telegram' };
    const bot = { id: 900, is_bot: true, first_name: 'Shop', username: 'shop_bot' };
    await inChat(telegram, telegram, 'Login code: 12345');
    await inChat(bot, bot, 'Your key');
    await inChat(bot, owner, 'A key for the bot');
    await inChat(owner, owner, 'Note to myself');
    await inChat(cara, cara, 'hi', { extra: { chat: { id: -5, type: 'group' } } });
    await inChat(cara, cara, undefined, { extra: { sticker: {} } });
    assert.deepEqual([events.length, sent.length], before);
  },
  async 'automation: a connection that we missed is asked for at Telegram'() {
    const eve = { id: 703, is_bot: false, first_name: 'Eve' };
    await inChat(eve, eve, 'Hello there', { link: 'link-asked' });
    assert.equal(events.at(-1).data.message, 'Hello there');
    assert.equal(calls.filter(([method]) => method === 'getBusinessConnection').length, 1);
  },
  async 'automation: a reply token cannot cross over to the other kind of chat'() {
    const { reply_token } = events.at(-1).data;
    assert.match(reply_token, /^c/);
    assert.equal((await post('/reply', { reply_token: reply_token.slice(1), text: 'x' })).status, 401);
  },
  async 'automation: old chats are erased every day'() {
    const sql = "UPDATE contact_messages SET created_at = created_at - 31 * 86400000 WHERE text = 'Hello there'";
    execFileSync(process.execPath, [wrangler, 'd1', 'execute', 'DB', '--local', '-c', config, '--persist-to', state, '--command', sql], {
      cwd: root,
      stdio: 'pipe',
    });
    const run = await fetch(`${worker}/cdn-cgi/handler/scheduled`);
    assert.equal(run.status, 200);
    const eve = { id: 703, is_bot: false, first_name: 'Eve' };
    await inChat(eve, eve, 'Me again', { link: 'link-asked' });
    assert.deepEqual(events.at(-1).data.history, []);
  },
  async 'automation: /forgetcontacts erases the chats, and a late answer goes nowhere'() {
    const open = events.at(-1);
    await says(owner, '/forgetcontacts');
    const before = sent.length;
    assert.equal((await reply(open, 'Late')).status, 409);
    assert.equal(sent.length, before);
    const eve = { id: 703, is_bot: false, first_name: 'Eve' };
    await inChat(eve, eve, 'New start', { link: 'link-asked' });
    assert.deepEqual(events.at(-1).data.history, []);
  },
  async 'automation: after disconnecting nothing is read or sent'() {
    const open = events.at(-1);
    for (const id of ['link-1', 'link-asked']) await update({ business_connection: connection(id, owner, { is_enabled: false }) });
    assert.match(sent.at(-1).text, /Disconnected/);
    const before = [events.length, sent.length];
    assert.equal((await reply(open, 'Too late')).status, 409);
    await inChat(cara, cara, 'Hello?');
    assert.deepEqual([events.length, sent.length], before);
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
