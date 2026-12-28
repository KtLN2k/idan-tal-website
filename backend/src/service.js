// Booking domain service. Store-agnostic (D1 in prod, memory in tests).
import { MIN, availableStarts, isSlotFree, msToZoned, addDays, normalizePhone, fmtTime, DEFAULT_TZ } from './core.js';

export class BookingError extends Error {
  constructor(code, status = 400) { super(code); this.code = code; this.status = status; }
}

const uid = (p) => `${p}_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`;
export const newToken = () => crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '').slice(0, 8);

export async function hashToken(token) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(token)));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
export async function tokenMatches(token, hash) {
  return !!token && !!hash && (await hashToken(token)) === hash;
}

export class BookingService {
  constructor(store, env = {}) { this.store = store; this.env = env; this.tz = env.TIMEZONE || DEFAULT_TZ; }

  async #ctx() {
    const config = await this.store.config();
    const settings = {};
    for (const [k, v] of Object.entries(config.settings)) settings[k] = Number.isNaN(+v) ? v : +v;
    return { config, settings };
  }

  #service(config, id) {
    const s = config.services.find(x => x.id === id && x.active);
    if (!s) throw new BookingError('service_not_found', 404);
    return s;
  }

  #barbersFor(config, serviceId, barberId) {
    const eligible = config.barbers.filter(b => b.active
      && config.barberServices.some(bs => bs.barber_id === b.id && bs.service_id === serviceId));
    const list = (!barberId || barberId === 'any') ? eligible : eligible.filter(b => b.id === barberId);
    if (!list.length) throw new BookingError('barber_not_found', 404);
    return list.sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0));
  }

  /** Availability for a date range. Returns [{date, slots:[{startMs,time,barberIds}]}] */
  async availability({ serviceId, barberId = 'any', from, days = 7 }, nowMs = Date.now()) {
    const { config, settings } = await this.#ctx();
    const service = this.#service(config, serviceId);
    const barbers = this.#barbersFor(config, serviceId, barberId);
    const startDate = from || msToZoned(nowMs, this.tz).date;
    const maxDays = Math.min(days, settings.horizon_days ?? 30);
    const out = [];
    for (let i = 0; i < maxDays; i++) {
      const date = addDays(startDate, i);
      const byStart = new Map();
      for (const barber of barbers) {
        const busy = await this.store.busy(barber.id,
          Date.parse(`${date}T00:00:00Z`) - 86400e3, Date.parse(`${date}T00:00:00Z`) + 2 * 86400e3, nowMs);
        for (const t of availableStarts({ config, barberId: barber.id, service, dateStr: date, busy, nowMs, settings, tz: this.tz })) {
          if (!byStart.has(t)) byStart.set(t, []);
          byStart.get(t).push(barber.id);
        }
      }
      out.push({
        date,
        slots: [...byStart.entries()].sort((a, b) => a[0] - b[0])
          .map(([startMs, barberIds]) => ({ startMs, time: fmtTime(startMs, this.tz), barberIds })),
      });
    }
    return { service, timezone: this.tz, days: out };
  }

  async #resolveBarber(config, settings, service, barberId, startMs, nowMs, excludeBookingId = null) {
    const candidates = this.#barbersFor(config, service.id, barberId);
    // "any": first barber (by sort) who is actually free at that start.
    for (const barber of candidates) {
      const busy = await this.store.busy(barber.id, startMs - 86400e3, startMs + 86400e3, nowMs, excludeBookingId);
      if (isSlotFree({ config, barberId: barber.id, service, busy, nowMs, settings, tz: this.tz }, startMs)) return barber;
    }
    throw new BookingError('slot_taken', 409);
  }

  /** Step 1 of checkout: reserve the slot for hold_ttl_min while details are entered. */
  async createHold({ serviceId, barberId = 'any', startMs }, nowMs = Date.now()) {
    const { config, settings } = await this.#ctx();
    const service = this.#service(config, serviceId);
    if (!Number.isFinite(startMs)) throw new BookingError('invalid_start');
    const horizon = nowMs + (settings.horizon_days ?? 30) * 86400e3;
    if (startMs > horizon) throw new BookingError('beyond_horizon');
    const barber = await this.#resolveBarber(config, settings, service, barberId, startMs, nowMs);
    const token = newToken();
    const hold = {
      id: uid('hold'), barber_id: barber.id, service_id: service.id,
      start_ms: startMs,
      end_ms: startMs + service.duration_min * MIN,
      occupied_end_ms: startMs + (service.duration_min + (service.buffer_min ?? 0)) * MIN,
      token_hash: await hashToken(token),
      expires_ms: nowMs + (settings.hold_ttl_min ?? 10) * MIN,
      created_at: nowMs,
    };
    // Cell-claim is the real arbiter if two customers race past the check above.
    if (!await this.store.createHold(hold, nowMs)) throw new BookingError('slot_taken', 409);
    return { holdId: hold.id, holdToken: token, barberId: barber.id, startMs, endMs: hold.end_ms, expiresMs: hold.expires_ms };
  }

  async releaseHold(holdId, token) {
    const hold = await this.store.getHold(holdId);
    if (!hold) return { released: false };
    if (!await tokenMatches(token, hold.token_hash)) throw new BookingError('forbidden', 403);
    await this.store.releaseHold(holdId);
    return { released: true };
  }

  #outboxFor(booking, config, kind, nowMs) {
    const barber = config.barbers.find(b => b.id === booking.barber_id);
    const service = config.services.find(s => s.id === booking.service_id);
    const payload = JSON.stringify({
      bookingId: booking.id, barberName: barber?.name, serviceName: service?.name,
      startMs: booking.start_ms, endMs: booking.end_ms,
      customerName: booking.customer_name, customerPhone: booking.customer_phone,
      googleEventId: booking.google_event_id ?? null,
      barberCalendarId: barber?.google_calendar_id ?? null,
    });
    const rows = [];
    const mk = (type) => ({
      id: uid('ob'), type, booking_id: booking.id, payload,
      status: 'pending', attempts: 0, next_attempt_ms: nowMs, created_at: nowMs,
    });
    if (booking.whatsapp_opt_in) rows.push(mk(`whatsapp.${kind}`));
    rows.push(mk(kind === 'confirmation' ? 'google.create'
      : kind === 'cancellation' ? 'google.delete' : 'google.update'));
    return rows;
  }

  /** Step 2: hold -> confirmed booking. Automatic: no shop approval needed. */
  async confirmBooking({ holdId, holdToken, customer }, nowMs = Date.now()) {
    const { config } = await this.#ctx();
    const hold = await this.store.getHold(holdId);
    if (!hold || hold.status !== 'active') throw new BookingError('hold_expired', 410);
    if (hold.expires_ms <= nowMs) { await this.store.releaseHold(holdId); throw new BookingError('hold_expired', 410); }
    if (!await tokenMatches(holdToken, hold.token_hash)) throw new BookingError('forbidden', 403);
    const phone = normalizePhone(customer?.phone);
    if (!customer?.name?.trim()) throw new BookingError('name_required');
    if (!phone) throw new BookingError('invalid_phone');
    const manageToken = newToken();
    const booking = {
      id: `bk_${hold.id.slice(5)}`, // deterministic: double-confirm cannot duplicate
      barber_id: hold.barber_id, service_id: hold.service_id,
      start_ms: hold.start_ms, end_ms: hold.end_ms, occupied_end_ms: hold.occupied_end_ms,
      customer_name: customer.name.trim(), customer_phone: phone,
      customer_email: customer.email ?? null, notes: customer.notes ?? null,
      status: 'confirmed', source: 'web',
      manage_token_hash: await hashToken(manageToken),
      whatsapp_opt_in: customer.whatsappOptIn === false ? 0 : 1,
      google_event_id: null, reminder_24h_sent: 0, reminder_2h_sent: 0,
      created_at: nowMs, updated_at: nowMs,
    };
    const outbox = this.#outboxFor(booking, config, 'confirmation', nowMs);
    if (!await this.store.confirmHold({ hold, booking, outbox })) throw new BookingError('hold_expired', 410);
    await this.store.audit('customer', 'booking.confirm', 'booking', booking.id);
    return { booking: this.#public(booking, config), manageToken };
  }

  #public(b, config) {
    return {
      id: b.id, status: b.status, barberId: b.barber_id, serviceId: b.service_id,
      barberName: config?.barbers.find(x => x.id === b.barber_id)?.name,
      serviceName: config?.services.find(x => x.id === b.service_id)?.name,
      startMs: b.start_ms, endMs: b.end_ms,
      date: msToZoned(b.start_ms, this.tz).date, time: fmtTime(b.start_ms, this.tz),
      customerName: b.customer_name,
    };
  }

  async #ownedBooking(id, token) {
    const b = await this.store.getBooking(id);
    if (!b) throw new BookingError('booking_not_found', 404);
    if (!await tokenMatches(token, b.manage_token_hash)) throw new BookingError('forbidden', 403);
    return b;
  }

  async getBooking(id, token) {
    const { config } = await this.#ctx();
    return this.#public(await this.#ownedBooking(id, token), config);
  }

  async cancelBooking(id, token, reason = null, nowMs = Date.now(), { admin = false } = {}) {
    const { config, settings } = await this.#ctx();
    const b = admin ? await this.store.getBooking(id) : await this.#ownedBooking(id, token);
    if (!b) throw new BookingError('booking_not_found', 404);
    if (b.status !== 'confirmed') throw new BookingError('not_cancellable', 409);
    if (!admin && b.start_ms - nowMs < (settings.cancel_cutoff_min ?? 120) * MIN) {
      throw new BookingError('too_late_to_cancel', 409);
    }
    const outbox = this.#outboxFor(b, config, 'cancellation', nowMs);
    if (!await this.store.cancelBooking(id, reason, nowMs, outbox)) throw new BookingError('not_cancellable', 409);
    await this.store.audit(admin ? 'admin' : 'customer', 'booking.cancel', 'booking', id, reason);
    return { cancelled: true, slotReleased: true };
  }

  async rescheduleBooking(id, token, { startMs, barberId }, nowMs = Date.now(), { admin = false } = {}) {
    const { config, settings } = await this.#ctx();
    const b = admin ? await this.store.getBooking(id) : await this.#ownedBooking(id, token);
    if (!b) throw new BookingError('booking_not_found', 404);
    if (b.status !== 'confirmed') throw new BookingError('not_reschedulable', 409);
    const service = this.#service(config, b.service_id);
    const barber = await this.#resolveBarber(config, settings, service, barberId ?? b.barber_id, startMs, nowMs, b.id);
    const endMs = startMs + service.duration_min * MIN;
    const occupiedEndMs = startMs + (service.duration_min + (service.buffer_min ?? 0)) * MIN;
    const moved = { ...b, barber_id: barber.id, start_ms: startMs, end_ms: endMs, occupied_end_ms: occupiedEndMs };
    const outbox = this.#outboxFor(moved, config, 'reschedule', nowMs);
    // Atomic in the store: if the new slot was just taken, the original stays.
    const ok = await this.store.rescheduleBooking(
      { booking: b, barberId: barber.id, startMs, endMs, occupiedEndMs, outbox }, nowMs);
    if (!ok) throw new BookingError('slot_taken', 409);
    await this.store.audit(admin ? 'admin' : 'customer', 'booking.reschedule', 'booking', id);
    return { booking: this.#public(moved, config) };
  }

  /** Admin manual booking / walk-in. Same double-booking protection. */
  async adminCreateBooking({ serviceId, barberId, startMs, customer }, nowMs = Date.now()) {
    const { config, settings } = await this.#ctx();
    const service = this.#service(config, serviceId);
    const barber = await this.#resolveBarber(config, settings, service, barberId ?? 'any', startMs, nowMs);
    const manageToken = newToken();
    const booking = {
      id: uid('bk'), barber_id: barber.id, service_id: service.id, start_ms: startMs,
      end_ms: startMs + service.duration_min * MIN,
      occupied_end_ms: startMs + (service.duration_min + (service.buffer_min ?? 0)) * MIN,
      customer_name: customer?.name?.trim() || 'לקוח', customer_phone: normalizePhone(customer?.phone) || '',
      customer_email: null, notes: customer?.notes ?? null, status: 'confirmed', source: 'admin',
      manage_token_hash: await hashToken(manageToken), whatsapp_opt_in: customer?.phone ? 1 : 0,
      google_event_id: null, reminder_24h_sent: 0, reminder_2h_sent: 0,
      created_at: nowMs, updated_at: nowMs,
    };
    if (!await this.store.createBookingDirect({ booking, outbox: this.#outboxFor(booking, config, 'confirmation', nowMs) }, nowMs)) {
      throw new BookingError('slot_taken', 409);
    }
    return { booking: this.#public(booking, config), manageToken };
  }

  /** Cron: release expired holds (frees slots), enqueue due reminders. */
  async runMaintenance(nowMs = Date.now()) {
    const expired = await this.store.expireHolds(nowMs);
    const { config } = await this.#ctx();
    let reminders = 0;
    for (const b of await this.store.dueReminders(nowMs)) {
      const kind = b.start_ms - nowMs <= 2 * 3600e3 && !b.reminder_2h_sent ? '2h' : '24h';
      const rows = this.#outboxFor(b, config, 'reminder', nowMs).filter(r => r.type.startsWith('whatsapp'));
      await this.store.enqueueOutbox(rows);
      await this.store.markReminder(b.id, kind);
      reminders++;
    }
    return { expiredHolds: expired, remindersQueued: reminders };
  }
}
