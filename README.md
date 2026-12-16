# Telegram bot with memory

A Cloudflare Worker that saves every person and every message in a D1 database, and lets an OpenBot agent answer.

```
Person -> Telegram -> Worker (saves the message) -> OpenBot (gets the message + past chat + notes)
Person <- Telegram <- Worker (saves the answer)  <- OpenBot
```

## Put it online

Run these in this folder, in this order:

| # | Command | What it does |
|---|---------|--------------|
| 1 | `npm install` | Gets the tools |
| 2 | `npx wrangler login` | Opens the browser to sign in to Cloudflare |
| 3 | `npm run db:create` | Creates the database and adds it to `wrangler.jsonc` |
| 4 | `npm run db:migrate` | Creates the tables |
| 5 | `npx wrangler secret put TELEGRAM_BOT_TOKEN` | Paste the token from @BotFather |
| 6 | `npx wrangler secret put OPENBOT_WEBHOOK_SECRET` | Paste the signing secret of the OpenBot routine |
| 7 | `npm run deploy` | Puts the Worker online and prints its address |

Step 5 asks to create a new Worker. Answer yes.

Then switch the bot over, in this order:

1. Update the OpenBot routine with the text in `openbot-routine.md`.
2. Stop the old `bridge.mjs` program. Telegram allows either the bridge or the Worker, not both.
3. Run `npm run connect -- https://tg-bot.<your-name>.workers.dev` with the address from step 7.

To go back: `npm run disconnect`, put the old routine text back, and start the bridge.

## Chat Automation: the bot in your own Telegram account

People write to you as usual, and the bot helps to answer in your name.

- **Turn it on:** in @BotFather, open the bot's settings and turn on Secretary Mode. Then add the bot in Telegram under Settings, Chat Automation, and allow it to reply.
- **Only your account works.** `OWNER_ID` in `wrangler.jsonc` is your Telegram user ID. Anyone else who adds the bot gets a notice with their own ID, and their chats are ignored.
- **Draft mode** is the default: the bot shows you each answer with the buttons Send and Skip.
- **You can always step in.** When you answer yourself, the bot drops its answer and stays out of that chat for 30 minutes (`QUIET_MINUTES`).
- **Never read:** messages from Telegram itself (login codes), chats with bots, Saved Messages and groups.
- **24 hours:** Telegram lets the bot answer only in chats where the person wrote within the last 24 hours.
- **Saved data:** chats stay in the database for 30 days and go to your OpenBot agent, which writes the answers. Edits and deletions in Telegram also change the saved copy.

Commands for you, in the chat with the bot:

| Command | What it does |
|---------|--------------|
| `/draft` | You approve each answer |
| `/auto` | Answers go out at once |
| `/forgetcontacts` | Erases all saved chats with your contacts |

## Try a new feature with a test bot

A bot can have only one address, so testing needs a second bot. The test Worker `tg-bot-test` has its own database, secrets and OpenBot routine, so the live bot is not touched.

| # | Command | What it does |
|---|---------|--------------|
| 1 | `/newbot` in @BotFather | Creates the test bot. Turn on its Secretary Mode too |
| 2 | `npm run test:create` | Creates the test database |
| 3 | `npm run test:migrate` | Creates its tables |
| 4 | `npx wrangler secret put TELEGRAM_BOT_TOKEN --env test` | Paste the token of the **test** bot |
| 5 | `npx wrangler secret put OPENBOT_WEBHOOK_SECRET --env test` | Paste the signing secret of the routine "Telegram TEST bot replies" |
| 6 | `npm run test:deploy` | Puts the test Worker online |
| 7 | `npm run connect -- https://tg-bot-test.<your-name>.workers.dev` | Paste the token of the **test** bot |

`npm run deploy` and `npm run db:migrate` change the live bot, so they work only on the branch `main`.

When the test is good, commit the branch and move it to the live bot:

```
git switch main
git merge test-chat-automation
npm run db:migrate
npm run deploy
npm run connect -- https://tg-bot.<your-name>.workers.dev
```

Then update the live routine with `openbot-routine.md`, and replace the test bot with the live one in Chat Automation.

## Look at the saved data

In the Cloudflare dashboard, open D1 and then `tg-bot`, or run:

```
npx wrangler d1 execute DB --remote --command "SELECT * FROM users"
npx wrangler d1 execute DB --remote --command "SELECT user_id, role, text FROM messages ORDER BY id DESC LIMIT 20"
```

## Good to know

- **Settings** are in `wrangler.jsonc`: `HISTORY_LIMIT` (past messages sent along, 20) and `HOURLY_LIMIT` (messages per person per hour, 30). Deploy again after a change.
- **OpenBot must be running** to answer. When it is off, the bot says so once, and Telegram sends the message again later. Telegram gives up after a while.
- **Private chats only.** Groups are ignored, so nobody's saved chat shows up in front of others.
- **Text only.** For a photo or file with a caption, only the caption is used.
- **`/forget`** erases a person from this database. Copies in the OpenBot chat stay until you delete them there.
- **A new bot token** means: repeat steps 5 and `npm run connect`.
- **Test** on this computer with `npm test`. It uses a fake Telegram and a fake OpenBot.
