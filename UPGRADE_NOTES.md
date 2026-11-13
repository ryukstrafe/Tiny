# Upgrade notes
Added: commands/upgrade.js (punishment, serverinfo/si, roles, rolepanel, reactionrole, verify, giveaway, rank, leaderboard, levels, nick, unwarn, softban, lockdown, snipe, say, afk, remind, suggest; ?si ?ui ?av ?rank ?lb shortcuts),
commands/center.js (/center staff dashboard), commands/trigger.js (/trigger), commands/embed.js (new embed builder), greet.js (welcome + invite tracker + /config).
Changed: ticket.js dashboard (theme toggle, unclaimed stat, ticket search + CSV export).
Setup: npm install, then npm i discord.js@latest (embed picture upload needs 14.24+), then npm start.

## Round 2
- /punishment is now /punishment create | view | edit with a "Proof / Evidence" category (photos, videos, links). Files are saved privately under <folder of DB_PATH>/evidence/<server>/<case>/ (Railway: /data/evidence).
- Ticket dashboard: Christmas Mode button (optional, remembered per browser) with snow, lights and festive colours; click again for the original theme.
