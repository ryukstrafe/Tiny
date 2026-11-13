# DynastySMP Bot (v2.0 upgrade)

Tickets • Antinuke • Logs • Automod • Moderation • Embeds • Polls. Every command works as **/command** and **`<prefix>command`** (default `*`, fully customizable per server).

## Setup
1. Create a bot at https://discord.com/developers/applications → Bot → copy the token. Enable **Server Members Intent** and **Message Content Intent**.
2. Node.js 20+ (22 recommended). In this folder: `npm install`.
3. `cp .env.example .env`, put the token in `.env` (never commit it; the bot refuses to start without `TOKEN`). Add `GUILD_ID` for instant slash commands.
4. `npm run check` (static checks) and `npm test`, then `npm start`.
5. Invite: `https://discord.com/oauth2/authorize?client_id=YOUR_CLIENT_ID&scope=bot%20applications.commands&permissions=8` (Administrator is simplest; for least privilege see ANTINUKE.md).
6. In Discord: `/ticket setup …`, `/log set …`, `/antinuke setup`, `/theme view`.

## Updating an existing install
1. **Stop the bot and copy `data.db` (and `data/tickets`) somewhere safe.**
2. Replace the project files with this package (keep your `.env` and database).
3. `npm install` and start. On first start the bot backs up the database to `backups/` and applies the migrations (additive only). The log line `💾 Database backed up to …` confirms it.
4. **Restore**: stop the bot, copy the `.bak` file from `backups/` over `data.db`, start the previous version.

## Prefix
`*prefix` shows it · `*prefix !` changes it (1–5 chars, no spaces or `` ` \ @ # < > ``, needs Manage Server) · `*prefix reset` · `@Bot help` always works. Ticket (`ticket.js`) commands also accept the bot prefix.

## UI
Cards are **bar-less** (Components V2). `/theme brand <name>`, `/theme emoji <slot> <emoji>` (unicode or `<:name:id>` custom emojis; unavailable emojis fall back to unicode), `/theme bar on` + `/theme accent #hex` if you want the coloured bar back. Ticket panels/embeds configured in the ticket dashboard remain normal embeds (Discord always draws a bar on embeds; set their colour to `#2B2D31` to blend it into dark mode).

## Modules
See `/help` (interactive) or `COMMANDS` below. Security: `antinuke` (see `ANTINUKE.md`) · Automod: `automod`, `mediaonly` · Moderation: `ban unban kick timeout untimeout warn warnings clearwarns purge slowmode lock unlock` · Tickets: `ticket …` · Logging: `log set|toggle|view` (types: message member mod channel role server voice automod antinuke ticket staff system) · Embeds: `embed`, `poll` · Utility: `prefix theme ping serverinfo userinfo avatar help`.

## Permissions & intents
Intents: Guilds, Guild Members*, Guild Messages, Message Content*, Guild Moderation (audit log events), Voice States, Invites, Expressions, Reactions (*privileged, toggle in the developer portal). Permissions depend on what you use: Manage Channels/Roles, Moderate/Kick/Ban Members, View Audit Log, Manage Messages, Send/Embed.

## Deployment
Persist `DB_PATH` (and `DATA_DIR` for tickets) on a volume. Run under a process manager; `SIGTERM` shuts down gracefully. If you later add the web dashboard, serve it only over HTTPS behind a reverse proxy.

## Known limitations
- **No web dashboard in this package.** The upload referenced `website.js` and `greet.js` but they were not included, so there was nothing to upgrade; the bot logs that they are absent and runs normally. Everything is configurable by commands. ticket.js's own dashboard is unchanged. Supply those files to continue.
- Prefix command parity is generated from the slash definitions (existing mechanism). Greeting/invite commands exist only if `greet.js` is supplied.
- Live behaviour against Discord could not be tested in the build environment (no network / no `discord.js` install). See `TEST_REPORT.md`.
