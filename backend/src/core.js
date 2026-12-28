// Pure availability engine + Asia/Jerusalem time helpers. No I/O: unit-tested.
export const MIN = 60_000;
export const DEFAULT_TZ = 'Asia/Jerusalem';

/** Offset (ms) of tz at instant `ms`: local = utc + offset. */
export function tzOffsetMs(ms, tz = DEFAULT_TZ) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms));
  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** Epoch ms for a wall-clock date+minutes in tz. Iterates once for DST edges. */
export function zonedToMs(dateStr, minutes, tz = DEFAULT_TZ) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d) + minutes * MIN;
  let ms = guess - tzOffsetMs(guess, tz);
  ms = guess - tzOffsetMs(ms, tz);
  return ms;
}

/** {date:'YYYY-MM-DD', weekday:0-6, minutes} for an instant in tz. */
export function msToZoned(ms, tz = DEFAULT_TZ) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, hourCycle: 'h23', weekday: 'short',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(ms));
  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    weekday,
    minutes: (+p.hour % 24) * 60 + +p.minute,
  };
}

export function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}

export function fmtTime(ms, tz = DEFAULT_TZ) {
  return new Intl.DateTimeFormat('he-IL', {
    timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(ms));
}

const overlaps = (aS, aE, bS, bE) => aS < bE && bS < aE;

/**
 * Working intervals (epoch ms) for one barber on one local date.
 * config: {workingHours, breaks, closures} rows as in schema.sql.
 * Barber-specific hours replace shop-wide hours for that weekday.
 */
export function dayIntervals(config, barberId, dateStr, tz = DEFAULT_TZ) {
  const weekday = msToZoned(zonedToMs(dateStr, 720, tz), tz).weekday;
  const own = config.workingHours.filter(r => r.barber_id === barberId && r.weekday === weekday);
  const rows = own.length ? own
    : config.workingHours.filter(r => !r.barber_id && r.weekday === weekday);
  let intervals = rows.map(r => ({
    start: zonedToMs(dateStr, r.start_min, tz),
    end: zonedToMs(dateStr, r.end_min, tz),
  }));

  const cuts = [];
  for (const b of config.breaks) {
    if (b.barber_id && b.barber_id !== barberId) continue;
    if (b.date === dateStr || b.weekday === weekday) {
      cuts.push([zonedToMs(dateStr, b.start_min, tz), zonedToMs(dateStr, b.end_min, tz)]);
    }
  }
  for (const c of config.closures) {
    if (c.date !== dateStr) continue;
    if (c.barber_id && c.barber_id !== barberId) continue;
    cuts.push(c.start_min == null
      ? [zonedToMs(dateStr, 0, tz), zonedToMs(addDays(dateStr, 1), 0, tz)]
      : [zonedToMs(dateStr, c.start_min, tz), zonedToMs(dateStr, c.end_min, tz)]);
  }
  for (const [cs, ce] of cuts) {
    const next = [];
    for (const iv of intervals) {
      if (!overlaps(iv.start, iv.end, cs, ce)) { next.push(iv); continue; }
      if (iv.start < cs) next.push({ start: iv.start, end: cs });
      if (ce < iv.end) next.push({ start: ce, end: iv.end });
    }
    intervals = next;
  }
  return intervals.filter(iv => iv.end > iv.start).sort((a, b) => a.start - b.start);
}

/**
 * Bookable start times for one barber+service on one date.
 * busy: [{start,end}] occupied intervals (bookings, live holds, Google busy),
 * already including buffers. Occupied length = duration + buffer, and it must
 * fit inside a working interval (buffer cannot spill into a break/closing).
 */
export function availableStarts({ config, barberId, service, dateStr, busy, nowMs, settings, tz = DEFAULT_TZ }) {
  const step = (settings.slot_step_min ?? 15) * MIN;
  const lead = (settings.lead_time_min ?? 60) * MIN;
  const occupied = (service.duration_min + (service.buffer_min ?? 0)) * MIN;
  const out = [];
  for (const iv of dayIntervals(config, barberId, dateStr, tz)) {
    // Align starts to the step grid from local midnight.
    const midnight = zonedToMs(dateStr, 0, tz);
    let t = midnight + Math.ceil((iv.start - midnight) / step) * step;
    for (; t + occupied <= iv.end; t += step) {
      if (t < nowMs + lead) continue;
      if (busy.some(b => overlaps(t, t + occupied, b.start, b.end))) continue;
      out.push(t);
    }
  }
  return out;
}

/** True if [start, start+occupied) is a valid, free slot right now. */
export function isSlotFree(args, startMs) {
  const { date } = msToZoned(startMs, args.tz ?? DEFAULT_TZ);
  return availableStarts({ ...args, dateStr: date }).includes(startMs);
}

/** 5-minute claim cells covering [startMs, endMs). */
export function cellsFor(startMs, endMs, cellMin = 5) {
  const cell = cellMin * MIN;
  const cells = [];
  for (let t = Math.floor(startMs / cell) * cell; t < endMs; t += cell) cells.push(t);
  return cells;
}

export function normalizePhone(raw) {
  let d = String(raw ?? '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('0')) d = '972' + d.slice(1);
  return /^9725\d{8}$/.test(d) ? d : null; // Israeli mobile
}
