# Crusty AFK Bot (Discord + Minecraft)

## Setup
1. `npm install`
2. Copy `.env.example` to `.env` and fill `DISCORD_TOKEN` + `CLIENT_ID`
3. `npm start`
4. In your server run `/setup role:@Member` — run it up to 4 times for 4 panels (different channels).
   It also auto-creates a private `#afk-bot-logs` channel.

Invite the bot with scopes `bot applications.commands` and permissions: Manage Channels, Send Messages, Embed Links, View Channels.

## Buttons
Register · Start Bot · Stop Bot · Restart Bot · Status · Delete (one bot per user, auto-reconnect with backoff, anti-AFK movement).

## Scaling notes
- `START_RATE` controls how many Minecraft bots join per second (queue based).
- One Node process realistically holds a few hundred to ~1–2k mineflayer bots (each is a full client).
  For 10,000 bots, run several processes/machines (e.g. 10 × 1,000) with PM2 and give each its own `data.json`/`MAX_BOTS`, or move storage to Redis/Postgres.
- Many servers (shards): use `ShardingManager` once the bot is in 2,500+ guilds.
