// In-memory store with the same semantics as the D1 store (incl. atomic cell
// claims). Used by tests and local demos; production uses store-d1.js.
import { cellsFor } from './core.js';

export class MemoryStore {
  constructor(seed = {}) {
    this.settings = { slot_step_min: 15, lead_time_min: 60, horizon_days: 30, hold_ttl_min: 10, cancel_cutoff_min: 120, cell_min: 5, ...(seed.settings ?? {}) };
    this.barbers = seed.barbers ?? [{ id: 'idan', name: 'עידן טל', active: 1, sort: 1 }];
    this.services = seed.services ?? [{ id: 'haircut', name: 'תספורת גברים', duration_min: 40, buffer_min: 5, price_agorot: null, active: 1, sort: 1 }];
    this.barberServices = seed.barberServices ?? this.barbers.flatMap(b => this.services.map(s => ({ barber_id: b.id, service_id: s.id })));
    this.workingHours = seed.workingHours ?? [0, 2, 3, 4].map(weekday => ({ barber_id: null, weekday, start_min: 600, end_min: 1110 }))
      .concat([{ barber_id: null, weekday: 5, start_min: 540, end_min: 780 }]);
    this.breaks = seed.breaks ?? [];
    this.closures = seed.closures ?? [];
    this.holds = new Map(); this.bookings = new Map();
    this.cells = new Map(); // `${barber}|${cell}` -> {owner_type,owner_id,expires_ms}
    this.externalBusy = seed.externalBusy ?? [];
    this.outbox = []; this.syncState = new Map(); this.auditLog = [];
  }

  async config() {
    return {
      settings: this.settings, barbers: this.barbers, services: this.services,
      barberServices: this.barberServices, workingHours: this.workingHours,
      breaks: this.breaks, closures: this.closures,
    };
  }

  #purgeExpired(nowMs) {
    for (const [k, c] of this.cells) {
      if (c.expires_ms != null && c.expires_ms <= nowMs) this.cells.delete(k);
    }
    for (const h of this.holds.values()) {
      if (h.status === 'active' && h.expires_ms <= nowMs) h.status = 'expired';
    }
  }

  async busy(barberId, fromMs, toMs, nowMs, excludeBookingId = null) {
    this.#purgeExpired(nowMs);
    const out = [];
    for (const b of this.bookings.values()) {
      if (b.barber_id === barberId && b.status === 'confirmed' && b.id !== excludeBookingId
        && b.start_ms < toMs && fromMs < b.occupied_end_ms) out.push({ start: b.start_ms, end: b.occupied_end_ms });
    }
    for (const h of this.holds.values()) {
      if (h.barber_id === barberId && h.status === 'active' && h.expires_ms > nowMs
        && h.start_ms < toMs && fromMs < h.occupied_end_ms) out.push({ start: h.start_ms, end: h.occupied_end_ms });
    }
    for (const e of this.externalBusy) {
      if (e.barber_id === barberId && e.start_ms < toMs && fromMs < e.end_ms) out.push({ start: e.start_ms, end: e.end_ms });
    }
    return out;
  }

  // Synchronous critical section: no await between check and claim.
  #claim(ownerType, ownerId, barberId, startMs, occupiedEndMs, expiresMs, nowMs, excludeOwnerId = null) {
    this.#purgeExpired(nowMs);
    const cells = cellsFor(startMs, occupiedEndMs, this.settings.cell_min);
    for (const cell of cells) {
      const existing = this.cells.get(`${barberId}|${cell}`);
      if (existing && existing.owner_id !== excludeOwnerId) return false;
    }
    for (const cell of cells) {
      this.cells.set(`${barberId}|${cell}`, { owner_type: ownerType, owner_id: ownerId, expires_ms: expiresMs });
    }
    return true;
  }

  #release(ownerId, keep = new Set()) {
    for (const [k, c] of this.cells) {
      if (c.owner_id === ownerId && !keep.has(k)) this.cells.delete(k);
    }
  }

  async createHold(hold, nowMs) {
    if (!this.#claim('hold', hold.id, hold.barber_id, hold.start_ms, hold.occupied_end_ms, hold.expires_ms, nowMs)) return false;
    this.holds.set(hold.id, { ...hold, status: 'active' });
    return true;
  }

  async getHold(id) { return this.holds.get(id) ?? null; }

  async releaseHold(id) {
    const h = this.holds.get(id);
    if (h && h.status === 'active') h.status = 'released';
    this.#release(id);
  }

  async confirmHold({ hold, booking, outbox }) {
    const h = this.holds.get(hold.id);
    if (!h || h.status !== 'active' || this.bookings.has(booking.id)) return false;
    h.status = 'converted';
    for (const c of this.cells.values()) {
      if (c.owner_id === hold.id) { c.owner_type = 'booking'; c.owner_id = booking.id; c.expires_ms = null; }
    }
    this.bookings.set(booking.id, { ...booking });
    this.outbox.push(...outbox);
    return true;
  }

  async createBookingDirect({ booking, outbox }, nowMs) {
    if (!this.#claim('booking', booking.id, booking.barber_id, booking.start_ms, booking.occupied_end_ms, null, nowMs)) return false;
    this.bookings.set(booking.id, { ...booking });
    this.outbox.push(...outbox);
    return true;
  }

  async getBooking(id) { return this.bookings.get(id) ?? null; }

  async cancelBooking(id, reason, nowMs, outbox) {
    const b = this.bookings.get(id);
    if (!b || b.status !== 'confirmed') return false;
    b.status = 'cancelled'; b.cancelled_at = nowMs; b.cancel_reason = reason ?? null; b.updated_at = nowMs;
    this.#release(id); // slot is free again immediately
    this.outbox.push(...outbox);
    return true;
  }

  async rescheduleBooking({ booking, barberId, startMs, endMs, occupiedEndMs, outbox }, nowMs) {
    const b = this.bookings.get(booking.id);
    if (!b || b.status !== 'confirmed') return false;
    const keep = new Set(cellsFor(startMs, occupiedEndMs, this.settings.cell_min).map(c => `${barberId}|${c}`));
    if (!this.#claim('booking', b.id, barberId, startMs, occupiedEndMs, null, nowMs, b.id)) return false;
    this.#release(b.id, keep);
    Object.assign(b, {
      barber_id: barberId, start_ms: startMs, end_ms: endMs, occupied_end_ms: occupiedEndMs,
      reminder_24h_sent: 0, reminder_2h_sent: 0, updated_at: nowMs,
    });
    this.outbox.push(...outbox);
    return true;
  }

  async expireHolds(nowMs) {
    let n = 0;
    for (const h of this.holds.values()) {
      if (h.status === 'active' && h.expires_ms <= nowMs) { h.status = 'expired'; n++; }
    }
    this.#purgeExpired(nowMs);
    return n;
  }

  async listBookings({ fromMs = 0, toMs = Infinity, status = null } = {}) {
    return [...this.bookings.values()]
      .filter(b => b.start_ms >= fromMs && b.start_ms < toMs && (!status || b.status === status))
      .sort((a, b) => a.start_ms - b.start_ms);
  }

  async dueReminders(nowMs) {
    return [...this.bookings.values()].filter(b => b.status === 'confirmed' && b.whatsapp_opt_in
      && ((b.start_ms - nowMs <= 24 * 3600e3 && b.start_ms > nowMs && !b.reminder_24h_sent)
        || (b.start_ms - nowMs <= 2 * 3600e3 && b.start_ms > nowMs && !b.reminder_2h_sent)));
  }

  async markReminder(id, kind) {
    const b = this.bookings.get(id);
    if (b) b[kind === '24h' ? 'reminder_24h_sent' : 'reminder_2h_sent'] = 1;
  }

  async enqueueOutbox(rows) { this.outbox.push(...rows); }
  async outboxDue(nowMs, limit = 20) {
    return this.outbox.filter(o => o.status === 'pending' && o.next_attempt_ms <= nowMs).slice(0, limit);
  }
  async markOutbox(id, status, error = null, nextAttemptMs = 0, nowMs = Date.now()) {
    const o = this.outbox.find(x => x.id === id);
    if (!o) return;
    o.status = status; o.attempts++; o.last_error = error; o.next_attempt_ms = nextAttemptMs;
    if (status === 'sent') o.sent_at = nowMs;
  }
  async setGoogleEventId(bookingId, eventId) {
    const b = this.bookings.get(bookingId);
    if (b) b.google_event_id = eventId;
  }
  async upsertExternalBusy(rows) {
    for (const r of rows) {
      const i = this.externalBusy.findIndex(e => e.barber_id === r.barber_id && e.google_event_id === r.google_event_id);
      if (i >= 0) this.externalBusy[i] = r; else this.externalBusy.push(r);
    }
  }
  async deleteExternalBusy(barberId, eventId) {
    this.externalBusy = this.externalBusy.filter(e => !(e.barber_id === barberId && e.google_event_id === eventId));
  }
  async getSyncState(key) { return this.syncState.get(key) ?? null; }
  async setSyncState(key, value) { this.syncState.set(key, value); }
  async audit(actor, action, entity, entityId, detail = null) {
    this.auditLog.push({ actor, action, entity, entity_id: entityId, detail, created_at: Date.now() });
  }
  // Admin CRUD (tables are plain arrays here)
  async putRow(table, row) {
    const arr = this[table];
    const i = arr.findIndex(r => String(r.id) === String(row.id));
    if (i >= 0) arr[i] = { ...arr[i], ...row }; else arr.push(row);
    return row;
  }
  async deleteRow(table, id) {
    this[table] = this[table].filter(r => String(r.id) !== String(id));
  }
  async setSetting(key, value) { this.settings[key] = value; }
}
