# Test report

Environment: Node 22, **no network and no `npm install`** (so no real `discord.js` / `better-sqlite3`).

## Run and passed (`npm test` → 42 tests, `npm run check`)
- Antinuke core: sliding window, dedupe, cooldown, bounded memory, per-guild/actor isolation, trust rules (owner/self/user/bot/role/per-action), audit attribution (single / ambiguous / stale / none), message-delete attribution incl. merged-count entries, dangerous-permission diff, config validation.
- Antinuke handler with fake guilds: disabled = no-op, one incident per burst, dry-run never punishes, live strip + hierarchy check, owner/bot/trusted never punished, kick/ban downgraded unless owner enabled, unattributed = alert only, guild isolation, permEscalation/adminGrant, protected targets, missing log channel fallback (owner DM), simulate = no action, only the alert role can be pinged.
- Database: upgrade of a pre-existing database (rows preserved, backup created and readable, schema v2, settings deep-merge, corrupt JSON handled, per-guild prefixes, config audit). Uses Node's `node:sqlite` through a test shim.
- Theme/UI: bar-less output, optional bar, ephemeral+V2 flags, embed→card conversion and truncation, emoji validation/fallback, select/button limits.
- Commands: every module loads, unique names, `/prefix` change/reset/validation/permission/audit, help menu content and per-user select lock.
- `npm run check`: syntax of all 29 files, every relative `require` resolves, dependencies declared.

## NOT run (and why)
- Live Discord behaviour (Components V2 rendering, select-menu update, audit-log events, lockdown, setup channel permissions): no network. The V2 payloads follow the documented API shape but must be verified on a staging server (checklist in `ANTINUKE.md`).
- `ticket.js` (1,840 lines) was only syntax-checked; its logic is unchanged except the two small prefix changes.
- Real `better-sqlite3` and `discord.js` ≥ 14.19 (needed for Components V2 flags): please run `npm install && npm test` once on your machine (set `REAL_SQLITE=1` to use the real driver in tests).
- Dashboard tests: there is no dashboard in this package.
