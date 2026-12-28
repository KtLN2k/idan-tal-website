# Idan Tal — Booking Backend (MVP)

Real booking engine behind the site drawer: live availability, automatic
confirmation, cancellation/reschedule that instantly frees the slot, WhatsApp
notifications and Google Calendar sync. **Not deployed yet** — see Deployment.

## How it works (the short version)

```
Site drawer ──► Worker API ──► D1 (SQLite)
                  │  availability = working hours − breaks − closures
                  │               − bookings − live holds − Google busy
                  ├─ POST /api/holds     reserve slot 10 min while typing details
                  ├─ POST /api/bookings  hold → confirmed, instantly, no approval
                  └─ outbox ──cron 5m──► WhatsApp (Meta Cloud API)
                                      └► Google Calendar (create/update/delete)
Cron also: expires holds (slot reopens), queues 24h/2h reminders, pulls
Google events Idan created manually so they block online booking.
```

**Double-booking prevention:** occupied time (service + buffer) is split into
5-minute `slot_cells` rows with `PRIMARY KEY (barber_id, cell_start_ms)`,
inserted in one atomic D1 batch with the hold/booking. Two customers racing
for the same chair: one batch commits, the other gets `409 slot_taken`.
Reschedule deletes old cells + claims new cells + moves the booking in one
batch — if the new slot was just taken, everything rolls back and the
original appointment stays. Cancel deletes the cells, so the slot is
bookable again in the same second.

**Times:** stored as epoch ms (UTC); hours/breaks/closures are wall-clock in
`Asia/Jerusalem` with DST-correct conversion (`src/core.js`, tested).

## Layout

| File | What |
|---|---|
| `src/core.js` | Pure availability engine + timezone helpers (no I/O) |
| `src/service.js` | Domain logic: availability, holds, confirm/cancel/reschedule, reminders |
| `src/store-d1.js` | Production store (D1 batches + cell claims) |
| `src/store-memory.js` | Same semantics in memory — used by tests |
| `src/integrations.js` | WhatsApp sender, Google sync + busy pull, outbox drainer |
| `src/index.js` | Worker routes: public API, admin API, webhooks, cron |
| `migrations/0001_init.sql` | Schema |
| `migrations/seed.sql` | Idan, services, hours from the current site |
| `test/booking.test.js` | 9 tests: hours/closed days, breaks, buffer, hold expiry, race, cancel, reschedule, any-barber + Google busy, reminders |

Run tests: `npm test` (no dependencies needed).

## API

Public (CORS-limited to `ALLOWED_ORIGINS`):
- `GET /api/services` — services + barbers
- `GET /api/availability?serviceId=haircut&barberId=any&from=2026-12-27&days=7`
- `POST /api/holds {serviceId, barberId, startMs}` → `{holdId, holdToken, expiresMs}` (409 if taken)
- `DELETE /api/holds/:id?token=…` — abandon checkout, slot frees now
- `POST /api/bookings {holdId, holdToken, customer:{name, phone, email?, notes?, whatsappOptIn}}`
  → `{booking, manageToken, whatsappFallback}` — keep `manageToken` in the
  confirmation screen / WhatsApp message; it is the customer's key.
- `GET /api/bookings/:id?token=…`
- `POST /api/bookings/:id/cancel {token, reason?}` — blocked inside `cancel_cutoff_min` (default 120)
- `POST /api/bookings/:id/reschedule {token, startMs, barberId?}`

Admin (`Authorization: Bearer $ADMIN_TOKEN`):
- `GET/POST /api/admin/bookings`, `POST /api/admin/bookings/:id/cancel|reschedule`
- `GET/PUT/DELETE /api/admin/{barbers|services|working_hours|breaks|closures}[/:id]`
- `PUT /api/admin/settings` — `slot_step_min, lead_time_min, horizon_days, hold_ttl_min, cancel_cutoff_min`
- `POST /api/admin/outbox/drain`, `POST /api/admin/google/pull`

Frontend wiring: the drawer currently builds a wa.me message. Point it at
`API_BASE` (the Worker URL): load availability for the chosen service/date,
create a hold when a time is picked, confirm on the details step, show the
returned booking + manage link. Until the Worker is deployed the wa.me flow
stays as fallback.

## Google Calendar sync design

- One Google Calendar per barber (`barbers.google_calendar_id`), fallback
  `GOOGLE_CALENDAR_ID`. Bookings appear as events
  `שירות — שם לקוח` with phone + booking id; deterministic event ids make
  retries idempotent. Cancel deletes, reschedule updates (recreates if Idan
  deleted it in Google).
- **Inbound:** cron pulls events incrementally (`syncToken`) into
  `external_busy`; anything Idan blocks in Google (personal, academy, …)
  stops being bookable online. Our own events are tagged
  (`extendedProperties.private.idanTalBookingId`) and skipped on pull.
- All-day Google events are *not* auto-mapped yet — use admin `closures`
  for holidays/vacations (explicit, no surprises). Push notifications
  (watch channels) can replace the 5-minute pull later; the pull is the
  reliable baseline and self-heals with full resync on `410`.
- Auth: OAuth2 refresh token stored as a Worker secret. One-time consent
  with Idan's Google account, scope `calendar.events` (+ `calendar.readonly`
  is covered by it). If the token is revoked, bookings keep working;
  outbox rows retry with backoff and surface as `failed` after 8 attempts.

## WhatsApp design

- Meta WhatsApp Cloud API, template messages in Hebrew:
  `booking_confirmation`, `booking_reminder`, `booking_cancellation`,
  `booking_reschedule` (names overridable via `WHATSAPP_TEMPLATE_*` vars).
  Templates need Meta approval; body params are
  `{{1}} name {{2}} service {{3}} barber {{4}} date {{5}} time`.
- Reminders at 24h and 2h before, once each, only with `whatsapp_opt_in`.
- Until the WhatsApp Business number/API is approved, sends are `skipped`
  and the API returns a `wa.me` fallback link — the shop still gets the
  booking in Google Calendar / admin list.
- Webhook endpoint `/webhooks/whatsapp` handles Meta verification;
  delivery-status logging is the next step there.

## Deployment (when Ben/Idan say go)

```bash
cd backend
npm i -D wrangler
npx wrangler login                      # Ben's Cloudflare account
npx wrangler d1 create idan-tal-booking # paste database_id into wrangler.toml
npm run db:migrate:remote
npm run db:seed:remote
npx wrangler secret put ADMIN_TOKEN     # long random string
npx wrangler secret put TOKEN_SECRET    # reserved for signed links
npm run deploy                          # → https://idan-tal-booking.<account>.workers.dev
```
Then: set `ALLOWED_ORIGINS` to the real site origin, point the drawer at the
Worker URL, and (optionally) map a custom domain like `api.idan-tal.co.il`.

Local dev: `npm run db:migrate:local && npm run db:seed:local && npm run dev`
with a `.dev.vars` file (see `.dev.vars.example`).

## Secrets / decisions needed from Idan

1. **Price list + real durations/buffers** per service (seed values are placeholders, prices are NULL).
2. **Barber roster** — who else takes bookings, their hours/days off, who does which service.
3. **Google account** for the shop calendar + one-time OAuth consent (refresh token → secret). Decide: one shared calendar or one per barber.
4. **WhatsApp**: is 050-493-9639 the Business number? Meta Business account + Cloud API phone-number-id + token, and approval of the 4 Hebrew templates. Note: moving a number to Cloud API removes it from the WhatsApp Business app — decide if a separate number is better.
5. Policies: lead time (default 60m), booking horizon (30d), cancel cutoff (2h), hold time (10m), breaks/lunch, holidays.
6. Domain/hosting for the site + API subdomain, and who holds the Cloudflare account.

## Known MVP limits

- No payments/deposits, no waitlist, no recurring bookings, no customer accounts (manage-token links instead).
- Availability is per-barber chair only (no shared resources like wash stations).
- Admin auth is a single bearer token — fine for one shop; add per-user auth before giving staff access.
- Rate limiting relies on Cloudflare; add Turnstile on hold creation if bots appear.
