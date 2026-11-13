# Antinuke guide

## Quick start
1. Give the bot **View Audit Log**, **Manage Channels**, **Manage Roles**, **Moderate/Kick/Ban Members** (only what the responses you choose need) and put its role **above** the roles it should be able to act on.
2. `/antinuke setup` — creates (or reuses) the private `SECURITY・LOGS` category and `antinuke-logs` channel. Names are editable (`category_name`, `channel_name`). Only the bot, the server owner and your alert role can see it.
3. `/antinuke enable` — starts in **dry-run**: incidents are logged but nobody is punished.
4. `/antinuke test` — posts a simulated incident so you can see the log format. No action is taken.
5. Tune `/antinuke threshold` and `/antinuke response`, add trusted people with `/antinuke trust add`, then go live with `/antinuke config key:dryrun value:off` (**server owner only**).

Every command also works with the prefix (`*antinuke status`, `*antinuke threshold channelDelete 3 10`).

## How detection works
- Primary signal: the Gateway `guildAuditLogEntryCreate` event (real time, already contains the executor). No polling, no fixed sleeps.
- Per guild + actor + action sliding window; the same audit entry is never counted twice; one burst creates one incident (cooldown, default 60 s).
- Incidents for one actor are processed one after another, so nobody is punished twice and no evidence is dropped. Follow-up API work runs on a bounded queue (200 items, 2 workers).
- Evidence is written to the `incidents` table **before** any remediation.

| Action key | What it watches | Default |
|---|---|---|
| channelCreate / channelDelete / channelUpdate | channels + permission overwrites | 5 / 3 / 6 per 10 s |
| roleCreate / roleDelete / roleUpdate | roles | 5 / 3 / 5 per 10 s |
| memberBan / memberKick | bans, kicks, prunes | 3 per 10 s |
| webhook | webhook create/update/delete | 3 per 10 s |
| botAdd | a bot was added | 1 per 60 s |
| emojiChange | emoji/sticker changes | 6 per 10 s |
| permEscalation | a role gained a dangerous permission | 1 per 60 s |
| adminGrant | a member was given a role with dangerous permissions | 1 per 60 s |
| guildUpdate | server settings changed | 3 per 60 s |

Dangerous permissions: Administrator, Manage Server/Roles/Channels/Webhooks/Expressions, Ban/Kick/Moderate Members, View Audit Log, Mention Everyone.
`protectedChannels` / `protectedRoles` (config) make a delete/update of those targets trigger immediately.

## Responses (per action)
`log` · `alert` (pings the alert role only) · `strip` (remove dangerous roles below the bot) · `timeout` · `kick` · `ban`.
Kick/ban only work after the **owner** runs `/antinuke config key:allowkickban value:on`; until then they are downgraded to `alert`.
Never punished: server owner, this bot, trusted users / roles / bots, per-action exemptions. Checked by real IDs and role membership, never by names.
If the executor is unknown or ambiguous the bot **alerts and does not punish**. If the actor's top role is not below the bot's, the attempt is skipped and reported as a hierarchy failure.

## Owner-only controls (anti-abuse)
`disable`, `trust add/remove`, `recover`, switching to live mode, enabling kick/ban, and lifting someone else's lockdown. A compromised admin cannot widen the allowlist or turn protection off. All changes are written to `config_audit` and posted to the log channel.

## Lockdown and recovery
- `/antinuke lockdown state:on` denies Send Messages for @everyone in text/announcement channels that were not already locked (never the log channel). Only the channels it changed are saved and restored by `state:off`.
- `/antinuke recover incident:<id>` (owner) re-adds roles stripped by that incident and removes its timeout.
- `/antinuke incidents` lists the last 10 incidents.

## Log channel problems
If the channel is deleted/hidden the incident is still saved; the bot posts a warning in the system channel or DMs the owner (at most every 10 minutes) and tells them to run `/antinuke setup`.

## What antinuke cannot do (Discord limits)
- Cannot restore deleted channels/roles/messages or their contents.
- Only sees what appears in the audit log; some actions are not logged, and entries can be merged or missing. Attribution is therefore never guessed.
- Cannot act on anyone whose role is above the bot's, on the owner, or without the needed permission.
- Latency depends on Discord. `/antinuke status` shows the **measured** event→detect and event→action times since restart; there is no 0 ms guarantee.
- Discord does not send audit entries for everything (e.g. some integration or invite abuse), so those are not covered.

## Staging checklist (do this before going live)
1. Test server, bot with the intended permissions, `/antinuke setup`, `/antinuke enable`, keep dry-run on.
2. Delete 3 throwaway channels quickly with a non-trusted test account → expect ONE incident "Would have applied …".
3. Repeat with the test account trusted → expect nothing. Repeat as the owner → nothing.
4. Add a role with Administrator to a test member → `adminGrant` incident.
5. Set `response channelDelete strip`, turn dry-run off (owner), repeat → roles removed; `/antinuke recover` restores them.
6. Delete the log channel, trigger again → owner/system-channel warning appears.
7. `/antinuke lockdown on`, then `off` → channels return to how they were.
