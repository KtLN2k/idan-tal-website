// WhatsApp (Meta Cloud API) + Google Calendar sync, driven by the outbox.
// Every function is a no-op "skipped" until its secrets are configured, so the
// booking engine works fully before Idan connects Google / WhatsApp Business.
import { fmtTime, msToZoned } from './core.js';

const heDate = (ms, tz) => new Intl.DateTimeFormat('he-IL', {
  timeZone: tz, weekday: 'long', day: 'numeric', month: 'long',
}).format(new Date(ms));

/** wa.me fallback link (works today, no API approval needed). */
export function waMeLink(phoneE164, text) {
  return `https://wa.me/${phoneE164}?text=${encodeURIComponent(text)}`;
}

const WA_TEMPLATES = {
  'whatsapp.confirmation': 'booking_confirmation',
  'whatsapp.reminder': 'booking_reminder',
  'whatsapp.cancellation': 'booking_cancellation',
  'whatsapp.reschedule': 'booking_reschedule',
};

async function sendWhatsApp(env, row, payload) {
  if (!env.WHATSAPP_TOKEN || !env.WHATSAPP_PHONE_NUMBER_ID) return 'skipped';
  const tz = env.TIMEZONE || 'Asia/Jerusalem';
  const res = await fetch(`https://graph.facebook.com/v21.0/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: payload.customerPhone,
      type: 'template',
      template: {
        name: env[`WHATSAPP_TEMPLATE_${row.type.split('.')[1].toUpperCase()}`] || WA_TEMPLATES[row.type],
        language: { code: 'he' },
        components: [{
          type: 'body',
          parameters: [payload.customerName, payload.serviceName, payload.barberName,
            heDate(payload.startMs, tz), fmtTime(payload.startMs, tz)]
            .map(text => ({ type: 'text', text: String(text ?? '') })),
        }],
      },
    }),
  });
  if (!res.ok) throw new Error(`whatsapp ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return 'sent';
}

// --- Google Calendar -------------------------------------------------------
// One calendar per barber (barbers.google_calendar_id) or GOOGLE_CALENDAR_ID
// fallback. OAuth2 refresh-token flow; the refresh token is a Worker secret
// obtained once with Idan's Google account (see README).
let cachedAccessToken = null; // per-isolate cache

async function googleAccessToken(env) {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.GOOGLE_REFRESH_TOKEN) return null;
  if (cachedAccessToken && cachedAccessToken.expires > Date.now() + 60_000) return cachedAccessToken.value;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: env.GOOGLE_REFRESH_TOKEN, grant_type: 'refresh_token',
    }),
  });
  if (!res.ok) throw new Error(`google token ${res.status}`);
  const data = await res.json();
  cachedAccessToken = { value: data.access_token, expires: Date.now() + data.expires_in * 1000 };
  return data.access_token;
}

const calendarIdFor = (env, payload) => payload.barberCalendarId || env.GOOGLE_CALENDAR_ID || 'primary';
const gcal = (env, token, path, init = {}) => fetch(`https://www.googleapis.com/calendar/v3${path}`, {
  ...init,
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
});

function eventBody(env, payload) {
  const tz = env.TIMEZONE || 'Asia/Jerusalem';
  return {
    summary: `${payload.serviceName} — ${payload.customerName}`,
    description: `הוזמן מהאתר. טלפון: ${payload.customerPhone}\nBooking: ${payload.bookingId}`,
    start: { dateTime: new Date(payload.startMs).toISOString(), timeZone: tz },
    end: { dateTime: new Date(payload.endMs).toISOString(), timeZone: tz },
    // Deterministic id => create is idempotent across outbox retries.
    id: `idantal${payload.bookingId.replace(/[^a-z0-9]/gi, '').toLowerCase()}`,
    extendedProperties: { private: { idanTalBookingId: payload.bookingId } },
  };
}

async function syncGoogle(env, store, row, payload) {
  const token = await googleAccessToken(env);
  if (!token) return 'skipped';
  const cal = encodeURIComponent(calendarIdFor(env, payload));
  const body = eventBody(env, payload);
  if (row.type === 'google.create') {
    const res = await gcal(env, token, `/calendars/${cal}/events`, { method: 'POST', body: JSON.stringify(body) });
    if (res.status === 409) return 'sent'; // already created by an earlier attempt
    if (!res.ok) throw new Error(`google create ${res.status}`);
    const ev = await res.json();
    await store.setGoogleEventId(payload.bookingId, ev.id);
  } else if (row.type === 'google.update') {
    const eventId = payload.googleEventId || body.id;
    const res = await gcal(env, token, `/calendars/${cal}/events/${encodeURIComponent(eventId)}`,
      { method: 'PUT', body: JSON.stringify({ ...body, id: eventId }) });
    if (res.status === 404) { // event was deleted in Google: recreate
      const retry = await gcal(env, token, `/calendars/${cal}/events`, { method: 'POST', body: JSON.stringify(body) });
      if (!retry.ok && retry.status !== 409) throw new Error(`google recreate ${retry.status}`);
    } else if (!res.ok) throw new Error(`google update ${res.status}`);
  } else if (row.type === 'google.delete') {
    const eventId = payload.googleEventId || body.id;
    const res = await gcal(env, token, `/calendars/${cal}/events/${encodeURIComponent(eventId)}`, { method: 'DELETE' });
    if (!res.ok && res.status !== 404 && res.status !== 410) throw new Error(`google delete ${res.status}`);
  }
  return 'sent';
}

/**
 * Pull Google events Idan created manually into external_busy, so they block
 * online booking. Incremental via syncToken; full resync on 410.
 * Events carrying our booking id are skipped (they are the bookings).
 */
export async function pullGoogleBusy(env, store, barbers, nowMs = Date.now()) {
  const token = await googleAccessToken(env);
  if (!token) return { skipped: true };
  let upserts = 0;
  for (const barber of barbers.filter(b => b.active)) {
    const calId = barber.google_calendar_id || env.GOOGLE_CALENDAR_ID || 'primary';
    const stateKey = `google:syncToken:${calId}`;
    let syncToken = await store.getSyncState(stateKey);
    let pageToken = null;
    do {
      const params = new URLSearchParams({ singleEvents: 'true', maxResults: '250' });
      if (syncToken) params.set('syncToken', syncToken);
      else {
        params.set('timeMin', new Date(nowMs - 86400e3).toISOString());
        params.set('timeMax', new Date(nowMs + 60 * 86400e3).toISOString());
      }
      if (pageToken) params.set('pageToken', pageToken);
      const res = await gcal(env, token, `/calendars/${encodeURIComponent(calId)}/events?${params}`);
      if (res.status === 410) { await store.setSyncState(stateKey, ''); syncToken = null; pageToken = null; continue; }
      if (!res.ok) throw new Error(`google list ${res.status}`);
      const data = await res.json();
      for (const ev of data.items ?? []) {
        if (ev.extendedProperties?.private?.idanTalBookingId) continue;
        if (ev.status === 'cancelled') { await store.deleteExternalBusy(barber.id, ev.id); continue; }
        const start = ev.start?.dateTime ? Date.parse(ev.start.dateTime) : null;
        const end = ev.end?.dateTime ? Date.parse(ev.end.dateTime) : null;
        if (start && end) {
          await store.upsertExternalBusy([{ barber_id: barber.id, google_event_id: ev.id, start_ms: start, end_ms: end, summary: ev.summary ?? null }]);
          upserts++;
        }
        // All-day events: treat as closure via admin closures table (manual) —
        // see README "Google sync design" for the all-day mapping decision.
      }
      pageToken = data.nextPageToken ?? null;
      if (data.nextSyncToken) await store.setSyncState(stateKey, data.nextSyncToken);
    } while (pageToken);
  }
  return { upserts };
}

/** Drain due outbox rows with exponential backoff. Safe to run every cron. */
export async function drainOutbox(env, store, nowMs = Date.now(), limit = 20) {
  const rows = await store.outboxDue(nowMs, limit);
  const result = { sent: 0, skipped: 0, failed: 0 };
  for (const row of rows) {
    const payload = JSON.parse(row.payload);
    try {
      const status = row.type.startsWith('whatsapp.')
        ? await sendWhatsApp(env, row, payload)
        : await syncGoogle(env, store, row, payload);
      await store.markOutbox(row.id, status, null, 0, nowMs);
      result[status === 'sent' ? 'sent' : 'skipped']++;
    } catch (e) {
      const attempts = (row.attempts ?? 0) + 1;
      const backoff = Math.min(2 ** attempts, 60) * 60_000;
      await store.markOutbox(row.id, attempts >= 8 ? 'failed' : 'pending',
        String(e.message ?? e).slice(0, 300), nowMs + backoff, nowMs);
      result.failed++;
    }
  }
  return result;
}

export { msToZoned };
