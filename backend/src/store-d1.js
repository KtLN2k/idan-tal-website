// Cloudflare D1 store. Critical writes use db.batch() (atomic in D1) plus the
// slot_cells PRIMARY KEY, so concurrent claims cannot double-book a barber.
import { cellsFor } from './core.js';

const cellInserts = (db, ownerType, ownerId, barberId, startMs, occupiedEndMs, expiresMs, cellMin) =>
  cellsFor(startMs, occupiedEndMs, cellMin).map(cell => db.prepare(
    'INSERT INTO slot_cells(barber_id,cell_start_ms,owner_type,owner_id,expires_ms) VALUES (?,?,?,?,?)',
  ).bind(barberId, cell, ownerType, ownerId, expiresMs));

const outboxInserts = (db, rows) => rows.map(r => db.prepare(
  `INSERT INTO outbox(id,type,booking_id,payload,status,attempts,next_attempt_ms,created_at)
   VALUES (?,?,?,?, 'pending',0,?,?)`,
).bind(r.id, r.type, r.booking_id, r.payload, r.next_attempt_ms, r.created_at));

const isConflict = (e) => /UNIQUE|PRIMARY KEY|constraint/i.test(String(e?.message ?? e));

export class D1Store {
  constructor(db) { this.db = db; this.cellMin = 5; }

  async config() {
    const [settings, barbers, services, barberServices, workingHours, breaks, closures] = await Promise.all([
      this.db.prepare('SELECT key,value FROM settings').all(),
      this.db.prepare('SELECT * FROM barbers ORDER BY sort').all(),
      this.db.prepare('SELECT * FROM services ORDER BY sort').all(),
      this.db.prepare('SELECT * FROM barber_services').all(),
      this.db.prepare('SELECT * FROM working_hours').all(),
      this.db.prepare('SELECT * FROM breaks').all(),
      this.db.prepare('SELECT * FROM closures').all(),
    ]);
    const s = Object.fromEntries(settings.results.map(r => [r.key, r.value]));
    this.cellMin = +s.cell_min || 5;
    return {
      settings: s, barbers: barbers.results, services: services.results,
      barberServices: barberServices.results, workingHours: workingHours.results,
      breaks: breaks.results, closures: closures.results,
    };
  }

  async #purgeExpired(nowMs) {
    await this.db.batch([
      this.db.prepare('DELETE FROM slot_cells WHERE expires_ms IS NOT NULL AND expires_ms<=?').bind(nowMs),
      this.db.prepare("UPDATE holds SET status='expired' WHERE status='active' AND expires_ms<=?").bind(nowMs),
    ]);
  }

  async busy(barberId, fromMs, toMs, nowMs, excludeBookingId = null) {
    const { results } = await this.db.prepare(`
      SELECT start_ms AS start, occupied_end_ms AS end FROM bookings
        WHERE barber_id=? AND status='confirmed' AND start_ms<? AND occupied_end_ms>? AND id<>?
      UNION ALL
      SELECT start_ms, occupied_end_ms FROM holds
        WHERE barber_id=? AND status='active' AND expires_ms>? AND start_ms<? AND occupied_end_ms>?
      UNION ALL
      SELECT start_ms, end_ms FROM external_busy
        WHERE barber_id=? AND start_ms<? AND end_ms>?`,
    ).bind(barberId, toMs, fromMs, excludeBookingId ?? '',
      barberId, nowMs, toMs, fromMs,
      barberId, toMs, fromMs).all();
    return results;
  }

  async createHold(hold, nowMs) {
    await this.#purgeExpired(nowMs);
    try {
      await this.db.batch([
        this.db.prepare(`INSERT INTO holds(id,barber_id,service_id,start_ms,end_ms,occupied_end_ms,token_hash,status,expires_ms,created_at)
          VALUES (?,?,?,?,?,?,?,'active',?,?)`)
          .bind(hold.id, hold.barber_id, hold.service_id, hold.start_ms, hold.end_ms,
            hold.occupied_end_ms, hold.token_hash, hold.expires_ms, hold.created_at),
        ...cellInserts(this.db, 'hold', hold.id, hold.barber_id, hold.start_ms, hold.occupied_end_ms, hold.expires_ms, this.cellMin),
      ]);
      return true;
    } catch (e) { if (isConflict(e)) return false; throw e; }
  }

  async getHold(id) {
    return await this.db.prepare('SELECT * FROM holds WHERE id=?').bind(id).first() ?? null;
  }

  async releaseHold(id) {
    await this.db.batch([
      this.db.prepare("UPDATE holds SET status='released' WHERE id=? AND status='active'").bind(id),
      this.db.prepare('DELETE FROM slot_cells WHERE owner_id=?').bind(id),
    ]);
  }

  async confirmHold({ hold, booking, outbox }) {
    try {
      await this.db.batch([
        this.db.prepare(`INSERT INTO bookings(id,barber_id,service_id,start_ms,end_ms,occupied_end_ms,
          customer_name,customer_phone,customer_email,notes,status,source,manage_token_hash,whatsapp_opt_in,
          google_event_id,reminder_24h_sent,reminder_2h_sent,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,'confirmed','web',?,?,NULL,0,0,?,?)`)
          .bind(booking.id, booking.barber_id, booking.service_id, booking.start_ms, booking.end_ms,
            booking.occupied_end_ms, booking.customer_name, booking.customer_phone, booking.customer_email,
            booking.notes, booking.manage_token_hash, booking.whatsapp_opt_in,
            booking.created_at, booking.updated_at),
        this.db.prepare(`UPDATE slot_cells SET owner_type='booking',owner_id=?,expires_ms=NULL WHERE owner_id=?`)
          .bind(booking.id, hold.id),
        this.db.prepare("UPDATE holds SET status='converted' WHERE id=?").bind(hold.id),
        ...outboxInserts(this.db, outbox),
      ]);
      return true;
    } catch (e) { if (isConflict(e)) return false; throw e; }
  }

  async createBookingDirect({ booking, outbox }, nowMs) {
    await this.#purgeExpired(nowMs);
    try {
      await this.db.batch([
        this.db.prepare(`INSERT INTO bookings(id,barber_id,service_id,start_ms,end_ms,occupied_end_ms,
          customer_name,customer_phone,customer_email,notes,status,source,manage_token_hash,whatsapp_opt_in,
          google_event_id,reminder_24h_sent,reminder_2h_sent,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,'confirmed',?,?,?,NULL,0,0,?,?)`)
          .bind(booking.id, booking.barber_id, booking.service_id, booking.start_ms, booking.end_ms,
            booking.occupied_end_ms, booking.customer_name, booking.customer_phone, booking.customer_email,
            booking.notes, booking.source, booking.manage_token_hash, booking.whatsapp_opt_in,
            booking.created_at, booking.updated_at),
        ...cellInserts(this.db, 'booking', booking.id, booking.barber_id, booking.start_ms, booking.occupied_end_ms, null, this.cellMin),
        ...outboxInserts(this.db, outbox),
      ]);
      return true;
    } catch (e) { if (isConflict(e)) return false; throw e; }
  }

  async getBooking(id) {
    return await this.db.prepare('SELECT * FROM bookings WHERE id=?').bind(id).first() ?? null;
  }

  async cancelBooking(id, reason, nowMs, outbox) {
    const res = await this.db.batch([
      this.db.prepare(`UPDATE bookings SET status='cancelled',cancelled_at=?,cancel_reason=?,updated_at=?
        WHERE id=? AND status='confirmed'`).bind(nowMs, reason, nowMs, id),
      this.db.prepare('DELETE FROM slot_cells WHERE owner_id=?').bind(id),
      ...outboxInserts(this.db, outbox),
    ]);
    return res[0].meta.changes > 0;
  }

  async rescheduleBooking({ booking, barberId, startMs, endMs, occupiedEndMs, outbox }, nowMs) {
    await this.#purgeExpired(nowMs);
    try {
      // Delete own cells, claim new cells, move booking — one atomic batch.
      // If a new cell is taken, the whole batch (incl. the delete) rolls back.
      await this.db.batch([
        this.db.prepare('DELETE FROM slot_cells WHERE owner_id=?').bind(booking.id),
        ...cellInserts(this.db, 'booking', booking.id, barberId, startMs, occupiedEndMs, null, this.cellMin),
        this.db.prepare(`UPDATE bookings SET barber_id=?,start_ms=?,end_ms=?,occupied_end_ms=?,
          reminder_24h_sent=0,reminder_2h_sent=0,updated_at=? WHERE id=? AND status='confirmed'`)
          .bind(barberId, startMs, endMs, occupiedEndMs, nowMs, booking.id),
        ...outboxInserts(this.db, outbox),
      ]);
      return true;
    } catch (e) { if (isConflict(e)) return false; throw e; }
  }

  async expireHolds(nowMs) {
    const before = await this.db.prepare(
      "SELECT COUNT(*) AS n FROM holds WHERE status='active' AND expires_ms<=?").bind(nowMs).first();
    await this.#purgeExpired(nowMs);
    return before?.n ?? 0;
  }

  async listBookings({ fromMs = 0, toMs = Number.MAX_SAFE_INTEGER, status = null } = {}) {
    const { results } = await this.db.prepare(
      `SELECT * FROM bookings WHERE start_ms>=? AND start_ms<? AND (? IS NULL OR status=?) ORDER BY start_ms`,
    ).bind(fromMs, toMs, status, status).all();
    return results;
  }

  async dueReminders(nowMs) {
    const { results } = await this.db.prepare(`
      SELECT * FROM bookings WHERE status='confirmed' AND whatsapp_opt_in=1 AND start_ms>?
        AND ((start_ms-?<=86400000 AND reminder_24h_sent=0)
          OR (start_ms-?<=7200000 AND reminder_2h_sent=0))`,
    ).bind(nowMs, nowMs, nowMs).all();
    return results;
  }

  async markReminder(id, kind) {
    await this.db.prepare(`UPDATE bookings SET ${kind === '24h' ? 'reminder_24h_sent' : 'reminder_2h_sent'}=1 WHERE id=?`)
      .bind(id).run();
  }

  async enqueueOutbox(rows) { if (rows.length) await this.db.batch(outboxInserts(this.db, rows)); }

  async outboxDue(nowMs, limit = 20) {
    const { results } = await this.db.prepare(
      `SELECT * FROM outbox WHERE status='pending' AND next_attempt_ms<=? ORDER BY created_at LIMIT ?`,
    ).bind(nowMs, limit).all();
    return results;
  }

  async markOutbox(id, status, error = null, nextAttemptMs = 0, nowMs = Date.now()) {
    await this.db.prepare(`UPDATE outbox SET status=?,attempts=attempts+1,last_error=?,next_attempt_ms=?,
      sent_at=CASE WHEN ?='sent' THEN ? ELSE sent_at END WHERE id=?`)
      .bind(status, error, nextAttemptMs, status, nowMs, id).run();
  }

  async setGoogleEventId(bookingId, eventId) {
    await this.db.prepare('UPDATE bookings SET google_event_id=? WHERE id=?').bind(eventId, bookingId).run();
  }

  async upsertExternalBusy(rows) {
    if (!rows.length) return;
    await this.db.batch(rows.map(r => this.db.prepare(
      `INSERT INTO external_busy(barber_id,google_event_id,start_ms,end_ms,summary,updated_at)
       VALUES (?,?,?,?,?,?) ON CONFLICT(barber_id,google_event_id)
       DO UPDATE SET start_ms=excluded.start_ms,end_ms=excluded.end_ms,summary=excluded.summary,updated_at=excluded.updated_at`,
    ).bind(r.barber_id, r.google_event_id, r.start_ms, r.end_ms, r.summary ?? null, Date.now())));
  }

  async deleteExternalBusy(barberId, eventId) {
    await this.db.prepare('DELETE FROM external_busy WHERE barber_id=? AND google_event_id=?')
      .bind(barberId, eventId).run();
  }

  async getSyncState(key) {
    const row = await this.db.prepare('SELECT value FROM sync_state WHERE key=?').bind(key).first();
    return row?.value ?? null;
  }

  async setSyncState(key, value) {
    await this.db.prepare(`INSERT INTO sync_state(key,value,updated_at) VALUES (?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
      .bind(key, value, Date.now()).run();
  }

  async audit(actor, action, entity, entityId, detail = null) {
    await this.db.prepare('INSERT INTO audit_log(actor,action,entity,entity_id,detail,created_at) VALUES (?,?,?,?,?,?)')
      .bind(actor, action, entity, entityId, detail, Date.now()).run();
  }

  // Admin CRUD — table/column names are allow-listed in index.js before calling.
  async putRow(table, row) {
    const cols = Object.keys(row);
    await this.db.prepare(`INSERT INTO ${table}(${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})
      ON CONFLICT(id) DO UPDATE SET ${cols.filter(c => c !== 'id').map(c => `${c}=excluded.${c}`).join(',')}`)
      .bind(...cols.map(c => row[c])).run();
    return row;
  }

  async deleteRow(table, id) {
    await this.db.prepare(`DELETE FROM ${table} WHERE id=?`).bind(id).run();
  }

  async setSetting(key, value) {
    await this.db.prepare(`INSERT INTO settings(key,value) VALUES (?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(key, String(value)).run();
  }
}
