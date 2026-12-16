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
