// Cloudflare Worker entry: public booking API + admin API + cron.
import { D1Store } from './store-d1.js';
import { BookingService, BookingError } from './service.js';
import { drainOutbox, pullGoogleBusy, waMeLink } from './integrations.js';

const ADMIN_TABLES = {
  barbers: ['id', 'name', 'active', 'sort', 'google_calendar_id', 'created_at'],
  services: ['id', 'name', 'duration_min', 'buffer_min', 'price_agorot', 'active', 'sort'],
  working_hours: ['id', 'barber_id', 'weekday', 'start_min', 'end_min'],
  breaks: ['id', 'barber_id', 'weekday', 'date', 'start_min', 'end_min', 'label'],
  closures: ['id', 'barber_id', 'date', 'start_min', 'end_min', 'label'],
};

function cors(env, req) {
  const origin = req.headers.get('Origin') ?? '';
  const allowed = (env.ALLOWED_ORIGINS ?? '').split(',').map(s => s.trim());
  return {
    'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0] ?? '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    Vary: 'Origin',
  };
}

const json = (env, req, data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors(env, req) },
});

async function body(req) {
  try { return await req.json(); } catch { throw new BookingError('invalid_json'); }
}

function requireAdmin(env, req) {
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!env.ADMIN_TOKEN || token !== env.ADMIN_TOKEN) throw new BookingError('unauthorized', 401);
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/$/, '') || '/';
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors(env, req) });
    const store = new D1Store(env.DB);
    const svc = new BookingService(store, env);
    const after = () => ctx.waitUntil(drainOutbox(env, store).catch(() => {}));

    try {
      // ---- public ----
      if (path === '/health') return json(env, req, { ok: true });
      if (path === '/api/services' && req.method === 'GET') {
        const c = await store.config();
        return json(env, req, {
          services: c.services.filter(s => s.active),
          barbers: c.barbers.filter(b => b.active).map(({ id, name }) => ({ id, name })),
        });
      }
      if (path === '/api/availability' && req.method === 'GET') {
        return json(env, req, await svc.availability({
          serviceId: url.searchParams.get('serviceId'),
          barberId: url.searchParams.get('barberId') ?? 'any',
          from: url.searchParams.get('from'),
          days: Math.min(+url.searchParams.get('days') || 7, 31),
        }));
      }
      if (path === '/api/holds' && req.method === 'POST') {
        const b = await body(req);
        return json(env, req, await svc.createHold(b), 201);
      }
      const holdMatch = path.match(/^\/api\/holds\/([\w-]+)$/);
      if (holdMatch && req.method === 'DELETE') {
        return json(env, req, await svc.releaseHold(holdMatch[1], url.searchParams.get('token')));
      }
      if (path === '/api/bookings' && req.method === 'POST') {
        const result = await svc.confirmBooking(await body(req));
        after();
        return json(env, req, {
          ...result,
          whatsappFallback: waMeLink(env.SHOP_PHONE_E164 ?? '972504939639',
            `שלום, קבעתי תור: ${result.booking.serviceName}, ${result.booking.date} ${result.booking.time} (${result.booking.id})`),
        }, 201);
      }
      const bookingMatch = path.match(/^\/api\/bookings\/([\w-]+)(?:\/(cancel|reschedule))?$/);
      if (bookingMatch) {
        const [, id, action] = bookingMatch;
        if (!action && req.method === 'GET') {
          return json(env, req, await svc.getBooking(id, url.searchParams.get('token')));
        }
        if (action === 'cancel' && req.method === 'POST') {
          const b = await body(req);
          const r = await svc.cancelBooking(id, b.token, b.reason ?? null);
          after();
          return json(env, req, r);
        }
        if (action === 'reschedule' && req.method === 'POST') {
          const b = await body(req);
          const r = await svc.rescheduleBooking(id, b.token, b);
          after();
          return json(env, req, r);
        }
      }

      // ---- WhatsApp webhook verification (Meta) ----
      if (path === '/webhooks/whatsapp' && req.method === 'GET') {
        if (url.searchParams.get('hub.verify_token') === env.WHATSAPP_VERIFY_TOKEN) {
          return new Response(url.searchParams.get('hub.challenge') ?? '');
        }
        return new Response('forbidden', { status: 403 });
      }
      if (path === '/webhooks/whatsapp' && req.method === 'POST') {
        // Delivery-status callbacks: acknowledge; extend to log per-message status.
        return json(env, req, { received: true });
      }

      // ---- admin ----
      if (path.startsWith('/api/admin/')) {
        requireAdmin(env, req);
        const rest = path.slice('/api/admin/'.length);
        if (rest === 'bookings' && req.method === 'GET') {
          return json(env, req, {
            bookings: await store.listBookings({
              fromMs: +url.searchParams.get('fromMs') || 0,
              toMs: +url.searchParams.get('toMs') || Number.MAX_SAFE_INTEGER,
              status: url.searchParams.get('status'),
            }),
          });
        }
        if (rest === 'bookings' && req.method === 'POST') {
          const r = await svc.adminCreateBooking(await body(req));
          after();
          return json(env, req, r, 201);
        }
        const adminBooking = rest.match(/^bookings\/([\w-]+)\/(cancel|reschedule)$/);
        if (adminBooking && req.method === 'POST') {
          const b = await body(req);
          const r = adminBooking[2] === 'cancel'
            ? await svc.cancelBooking(adminBooking[1], null, b.reason ?? null, Date.now(), { admin: true })
            : await svc.rescheduleBooking(adminBooking[1], null, b, Date.now(), { admin: true });
          after();
          return json(env, req, r);
        }
        if (rest === 'settings' && req.method === 'PUT') {
          const b = await body(req);
          for (const [k, v] of Object.entries(b)) await store.setSetting(k, v);
          return json(env, req, { ok: true });
        }
        if (rest === 'outbox/drain' && req.method === 'POST') {
          return json(env, req, await drainOutbox(env, store));
        }
        if (rest === 'google/pull' && req.method === 'POST') {
          const c = await store.config();
          return json(env, req, await pullGoogleBusy(env, store, c.barbers));
        }
        const tableMatch = rest.match(/^(\w+)(?:\/([\w-]+))?$/);
        if (tableMatch && ADMIN_TABLES[tableMatch[1]]) {
          const [, table, id] = tableMatch;
          if (req.method === 'GET') {
            const c = await store.config();
            const key = { working_hours: 'workingHours' }[table] ?? table;
            return json(env, req, { [table]: c[key] ?? [] });
          }
          if (req.method === 'PUT') {
            const b = await body(req);
            const row = Object.fromEntries(Object.entries(b).filter(([k]) => ADMIN_TABLES[table].includes(k)));
            if (table === 'barbers' && !row.created_at) row.created_at = Date.now();
            return json(env, req, await store.putRow(table, row));
          }
          if (req.method === 'DELETE' && id) {
            await store.deleteRow(table, id);
            return json(env, req, { deleted: true });
          }
        }
      }

      return json(env, req, { error: 'not_found' }, 404);
    } catch (e) {
      if (e instanceof BookingError) return json(env, req, { error: e.code }, e.status);
      console.error(e);
      return json(env, req, { error: 'internal' }, 500);
    }
  },

  // Every 5 minutes: release expired holds (slots reopen automatically),
  // queue 24h/2h WhatsApp reminders, drain outbox, pull Google busy blocks.
  async scheduled(_event, env, ctx) {
    const store = new D1Store(env.DB);
    const svc = new BookingService(store, env);
    ctx.waitUntil((async () => {
      await svc.runMaintenance();
      const c = await store.config();
      await pullGoogleBusy(env, store, c.barbers).catch(e => console.error('google pull', e));
      await drainOutbox(env, store);
    })());
  },
};
