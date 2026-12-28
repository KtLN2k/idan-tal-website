-- Idan Tal booking MVP — D1 (SQLite). All instants are epoch milliseconds (UTC).
-- Local wall-clock rules (hours/breaks) are minutes-from-midnight in Asia/Jerusalem.

PRAGMA foreign_keys = ON;

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE barbers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0,
  google_calendar_id TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE services (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  duration_min INTEGER NOT NULL CHECK (duration_min > 0),
  buffer_min INTEGER NOT NULL DEFAULT 0 CHECK (buffer_min >= 0),
  price_agorot INTEGER,               -- NULL until Idan confirms price list
  active INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE barber_services (
  barber_id TEXT NOT NULL REFERENCES barbers(id),
  service_id TEXT NOT NULL REFERENCES services(id),
  PRIMARY KEY (barber_id, service_id)
);

-- weekday: 0=Sunday .. 6=Saturday (JS getDay convention)
CREATE TABLE working_hours (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  barber_id TEXT REFERENCES barbers(id),   -- NULL = shop-wide default
  weekday INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  start_min INTEGER NOT NULL,
  end_min INTEGER NOT NULL,
  CHECK (end_min > start_min)
);

CREATE TABLE breaks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  barber_id TEXT REFERENCES barbers(id),   -- NULL = all barbers
  weekday INTEGER CHECK (weekday BETWEEN 0 AND 6),  -- weekly break when set
  date TEXT,                               -- YYYY-MM-DD one-off break when set
  start_min INTEGER NOT NULL,
  end_min INTEGER NOT NULL,
  label TEXT,
  CHECK (end_min > start_min),
  CHECK ((weekday IS NULL) != (date IS NULL))
);

-- Holidays / vacations / full or partial closures. barber_id NULL = whole shop.
CREATE TABLE closures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  barber_id TEXT REFERENCES barbers(id),
  date TEXT NOT NULL,                      -- YYYY-MM-DD (Asia/Jerusalem)
  start_min INTEGER,                       -- NULL pair = all day
  end_min INTEGER,
  label TEXT
);

CREATE TABLE holds (
  id TEXT PRIMARY KEY,
  barber_id TEXT NOT NULL REFERENCES barbers(id),
  service_id TEXT NOT NULL REFERENCES services(id),
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,                 -- service end (without buffer)
  occupied_end_ms INTEGER NOT NULL,        -- end + buffer
  token_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',   -- active|converted|expired|released
  expires_ms INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_holds_expiry ON holds(status, expires_ms);
CREATE INDEX idx_holds_range ON holds(barber_id, start_ms, occupied_end_ms);

CREATE TABLE bookings (
  id TEXT PRIMARY KEY,
  barber_id TEXT NOT NULL REFERENCES barbers(id),
  service_id TEXT NOT NULL REFERENCES services(id),
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  occupied_end_ms INTEGER NOT NULL,
  customer_name TEXT NOT NULL,
  customer_phone TEXT NOT NULL,            -- E.164 digits, e.g. 9725...
  customer_email TEXT,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'confirmed',-- confirmed|cancelled|completed|no_show
  source TEXT NOT NULL DEFAULT 'web',      -- web|admin|walk_in|phone
  manage_token_hash TEXT NOT NULL,
  whatsapp_opt_in INTEGER NOT NULL DEFAULT 1,
  google_event_id TEXT,
  reminder_24h_sent INTEGER NOT NULL DEFAULT 0,
  reminder_2h_sent INTEGER NOT NULL DEFAULT 0,
  cancelled_at INTEGER,
  cancel_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_bookings_range ON bookings(barber_id, status, start_ms, occupied_end_ms);
CREATE INDEX idx_bookings_phone ON bookings(customer_phone, start_ms);

-- Double-booking prevention: occupied time is discretised into 5-minute cells.
-- PRIMARY KEY (barber_id, cell_start_ms) makes concurrent claims for the same
-- barber/time impossible at the storage layer, whatever the application does.
-- Cells are inserted for holds and bookings in one D1 batch (atomic): either
-- every cell is claimed or none is. Expired hold cells are deleted lazily
-- before a claim and by cron; the PK still arbitrates any race.
CREATE TABLE slot_cells (
  barber_id TEXT NOT NULL,
  cell_start_ms INTEGER NOT NULL,
  owner_type TEXT NOT NULL,                -- hold|booking|block
  owner_id TEXT NOT NULL,
  expires_ms INTEGER,                      -- holds only
  PRIMARY KEY (barber_id, cell_start_ms)
);
CREATE INDEX idx_cells_owner ON slot_cells(owner_type, owner_id);
CREATE INDEX idx_cells_expiry ON slot_cells(expires_ms);

-- Busy intervals pulled from Google Calendar (events created outside the site).
CREATE TABLE external_busy (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  barber_id TEXT NOT NULL REFERENCES barbers(id),
  google_event_id TEXT NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  summary TEXT,
  updated_at INTEGER NOT NULL,
  UNIQUE (barber_id, google_event_id)
);
CREATE INDEX idx_external_range ON external_busy(barber_id, start_ms, end_ms);

-- Transactional outbox: written in the same batch as the booking change,
-- drained by cron / after-response. This is how WhatsApp + Google stay
-- eventually-consistent without ever blocking or rolling back a booking.
CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,        -- whatsapp.confirmation|whatsapp.reminder|whatsapp.cancellation|whatsapp.reschedule|google.create|google.update|google.delete
  booking_id TEXT,
  payload TEXT NOT NULL,     -- JSON snapshot
  status TEXT NOT NULL DEFAULT 'pending',  -- pending|sent|failed|skipped
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_ms INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  sent_at INTEGER
);
CREATE INDEX idx_outbox_due ON outbox(status, next_attempt_ms);

CREATE TABLE sync_state (
  key TEXT PRIMARY KEY,      -- e.g. google:syncToken:<calendarId>, google:watch:<calendarId>
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL,       -- customer|admin|system
  action TEXT NOT NULL,
  entity TEXT,
  entity_id TEXT,
  detail TEXT,
  created_at INTEGER NOT NULL
);
