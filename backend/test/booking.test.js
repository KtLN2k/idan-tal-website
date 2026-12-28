import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/store-memory.js';
import { BookingService } from '../src/service.js';
import { zonedToMs, msToZoned } from '../src/core.js';

// A fixed "now": Sunday 2026-12-27 08:00 Israel time (shop opens 10:00).
const NOW = zonedToMs('2026-12-27', 8 * 60);
const at = (date, h, m = 0) => zonedToMs(date, h * 60 + m);

function make(seed) {
  const store = new MemoryStore(seed);
  return { store, svc: new BookingService(store, {}) };
}

async function book(svc, startMs, now = NOW, name = 'דנה') {
  const hold = await svc.createHold({ serviceId: 'haircut', startMs }, now);
  return svc.confirmBooking(
    { holdId: hold.holdId, holdToken: hold.holdToken, customer: { name, phone: '050-1234567' } }, now);
}

test('timezone conversion round-trips, incl. DST', () => {
  assert.equal(msToZoned(zonedToMs('2026-12-27', 600)).minutes, 600); // winter UTC+2
  assert.equal(msToZoned(zonedToMs('2026-07-01', 600)).minutes, 600);  // summer UTC+3
  assert.equal(msToZoned(at('2026-12-27', 10)).weekday, 0);            // Sunday
});

test('availability: open Sunday, closed Monday & Saturday, lead time respected', async () => {
  const { svc } = make();
  const { days } = await svc.availability({ serviceId: 'haircut', from: '2026-12-27', days: 7 }, NOW);
  const byDate = Object.fromEntries(days.map(d => [d.date, d.slots]));
  assert.ok(byDate['2026-12-27'].length > 0);
  assert.equal(byDate['2026-12-27'][0].time, '10:00');
  assert.equal(byDate['2026-12-28'].length, 0); // Monday closed
  assert.equal(byDate['2027-01-01'].at(-1).time, '12:15'); // Fri: 40+5 fits before 13:00
  assert.equal(byDate['2027-01-02'].length, 0); // Saturday closed
  // Same-day lead time: at 09:30 with 60m lead, first slot is 10:30.
  const late = await svc.availability({ serviceId: 'haircut', from: '2026-12-27', days: 1 }, at('2026-12-27', 9, 30));
  assert.equal(late.days[0].slots[0].time, '10:30');
});

test('breaks, closures and buffer shape the slots', async () => {
  const { svc } = make({
    breaks: [{ barber_id: null, weekday: 0, date: null, start_min: 780, end_min: 840, label: 'צהריים' }],
    closures: [{ barber_id: null, date: '2026-12-29', start_min: null, end_min: null, label: 'חופש' }],
  });
  const { days } = await svc.availability({ serviceId: 'haircut', from: '2026-12-27', days: 3 }, NOW);
  const sun = days[0].slots.map(s => s.time);
  assert.ok(!sun.includes('12:30')); // 12:30+45m would spill into 13:00 break
  assert.ok(sun.includes('12:15'));  // 12:15+45m ends exactly 13:00
  assert.ok(!sun.includes('13:00') && sun.includes('14:00'));
  assert.equal(days[2].slots.length, 0); // closure day
});

test('hold blocks the slot, expiry releases it automatically', async () => {
  const { svc } = make();
  const start = at('2026-12-27', 10);
  await svc.createHold({ serviceId: 'haircut', startMs: start }, NOW);
  await assert.rejects(svc.createHold({ serviceId: 'haircut', startMs: start }, NOW),
    (e) => e.code === 'slot_taken');
  // 11 minutes later the 10-minute hold has expired: slot is free again.
  const later = NOW + 11 * 60_000;
  const { expiredHolds } = await svc.runMaintenance(later);
  assert.equal(expiredHolds, 1);
  const hold2 = await svc.createHold({ serviceId: 'haircut', startMs: start }, later);
  assert.ok(hold2.holdId);
});

test('double-booking race: only one confirm wins, neighbours respect buffer', async () => {
  const { svc, store } = make();
  const start = at('2026-12-27', 10);
  const { booking } = await book(svc, start);
  assert.equal(booking.status, 'confirmed');
  await assert.rejects(svc.createHold({ serviceId: 'haircut', startMs: start }, NOW),
    (e) => e.code === 'slot_taken');
  await assert.rejects(svc.createHold({ serviceId: 'haircut', startMs: at('2026-12-27', 10, 30) }, NOW),
    (e) => e.code === 'slot_taken'); // inside 40m service + 5m buffer
  const ok = await svc.createHold({ serviceId: 'haircut', startMs: at('2026-12-27', 10, 45) }, NOW);
  assert.ok(ok.holdId);
  // Confirmation queued WhatsApp + Google outbox rows.
  assert.deepEqual(store.outbox.map(o => o.type).sort(), ['google.create', 'whatsapp.confirmation']);
});

test('cancel frees the slot immediately; cutoff enforced for customers', async () => {
  const { svc } = make();
  const start = at('2026-12-29', 10);
  const { booking, manageToken } = await book(svc, start);
  await svc.cancelBooking(booking.id, manageToken, null, NOW);
  const again = await book(svc, start, NOW, 'אבי'); // rebooked same slot
  assert.equal(again.booking.status, 'confirmed');
  // Inside the 2h cutoff a customer cannot cancel, admin can.
  const soon = at('2026-12-27', 10);
  const b2 = await book(svc, soon);
  await assert.rejects(svc.cancelBooking(b2.booking.id, b2.manageToken, null, at('2026-12-27', 9)),
    (e) => e.code === 'too_late_to_cancel');
  await svc.cancelBooking(b2.booking.id, null, null, at('2026-12-27', 9), { admin: true });
});

test('reschedule moves atomically; conflict keeps the original', async () => {
  const { svc } = make();
  const a = await book(svc, at('2026-12-27', 10));
  const b = await book(svc, at('2026-12-27', 12), NOW, 'אבי');
  await assert.rejects(
    svc.rescheduleBooking(a.booking.id, a.manageToken, { startMs: at('2026-12-27', 12) }, NOW),
    (e) => e.code === 'slot_taken');
  const still = await svc.getBooking(a.booking.id, a.manageToken);
  assert.equal(still.time, '10:00'); // original untouched
  const moved = await svc.rescheduleBooking(a.booking.id, a.manageToken, { startMs: at('2026-12-27', 14) }, NOW);
  assert.equal(moved.booking.time, '14:00');
  // Old slot is bookable again.
  await book(svc, at('2026-12-27', 10), NOW, 'נועה');
  assert.ok(b.booking.id);
});

test('"any barber" assigns a free barber; Google busy blocks slots', async () => {
  const { svc } = make({
    barbers: [
      { id: 'idan', name: 'עידן טל', active: 1, sort: 1 },
      { id: 'team', name: 'צוות', active: 1, sort: 2 },
    ],
    externalBusy: [{
      barber_id: 'idan', google_event_id: 'g1',
      start_ms: at('2026-12-27', 10), end_ms: at('2026-12-27', 12), summary: 'אישי',
    }],
  });
  const hold = await svc.createHold({ serviceId: 'haircut', barberId: 'any', startMs: at('2026-12-27', 10) }, NOW);
  assert.equal(hold.barberId, 'team'); // Idan busy in Google, team free
  await assert.rejects(
    svc.createHold({ serviceId: 'haircut', barberId: 'idan', startMs: at('2026-12-27', 11) }, NOW),
    (e) => e.code === 'slot_taken');
});

test('reminders queue once at 24h and 2h', async () => {
  const { svc, store } = make();
  await book(svc, at('2026-12-29', 10));
  let r = await svc.runMaintenance(at('2026-12-28', 10, 30)); // 23.5h before
  assert.equal(r.remindersQueued, 1);
  r = await svc.runMaintenance(at('2026-12-28', 11));          // not again
  assert.equal(r.remindersQueued, 0);
  r = await svc.runMaintenance(at('2026-12-29', 8, 30));       // 1.5h before
  assert.equal(r.remindersQueued, 1);
  assert.equal(store.outbox.filter(o => o.type === 'whatsapp.reminder').length, 2);
});
