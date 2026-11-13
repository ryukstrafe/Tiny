# Changelog

## 2.0.0 — upgrade (nothing removed, everything below is additive)

**UI**
- New bar-less UI layer (`lib/theme.js`, Discord Components V2): every `say()` reply, every log, automod notices and the new help use clean cards with **no coloured side bar**. Existing `logE()/say()` call sites were upgraded automatically (embeds are converted on send).
- Per-server branding and emoji slots (`/theme view|brand|bar|accent|emoji`). Custom `<:name:id>` / `<a:name:id>` emojis are validated and fall back to unicode if deleted or not visible to the bot. Optional side bar can be switched back on per server.
- Interactive `/help` with a module select menu; only modules that are really loaded are listed.

**Prefix**
- Customizable per server, 1–5 characters (was 1–3): `*prefix <new>`, `/prefix`, `*prefix reset`. `@Bot command` also works. Default for new servers via `DEFAULT_PREFIX`. Ticket commands now follow the bot prefix by default (`useBotPrefix` true for new settings).

**Security**
- New antinuke (`/antinuke`, prefix equivalents): see `ANTINUKE.md`. Disabled + dry-run by default.

**Logging**
- Message-delete log in the requested format (Author / Channel / Message / Attachments / Deleted by / Time / Jump link) with honest "Unknown / not reliably attributable".
- New log categories `antinuke`, `ticket`, `staff`, `system`; webhook, sticker and emoji-rename logs; mentions are always suppressed in logs.

**Reliability**
- Versioned migrations with automatic backup (`backups/`) before the first migration; settings deep-merge so new defaults reach old servers; corrupt settings JSON no longer crashes (defaults used, row left untouched).
- Incident + configuration-audit tables. Graceful shutdown, `unhandledRejection` handling, startup token validation.
- `npm test` (42 tests) and `npm run check` (syntax / imports / dependency check).

**Preserved**: all commands & names, prefix/slash parity, tickets (`ticket.js`, legacy `commands/ticket.js` kept but not loaded), SQLite data, existing log settings, custom ticket emojis.

**Not included / not changed**: `greet.js` and `website.js` were not in the uploaded project, so there is no web dashboard in this package (ticket.js's own dashboard is untouched). See `README` → Known limitations.
