-- Seed from the current site (idan-tal.co.il / mockup). Prices are NULL and
-- durations are PLACEHOLDERS until Idan confirms them. Hours: Sun/Tue/Wed/Thu
-- 10:00-18:30, Mon closed, Fri 09:00-13:00, Sat closed.
INSERT OR IGNORE INTO settings(key,value) VALUES
  ('timezone','Asia/Jerusalem'),
  ('slot_step_min','15'),
  ('lead_time_min','60'),
  ('horizon_days','30'),
  ('hold_ttl_min','10'),
  ('cancel_cutoff_min','120'),
  ('cell_min','5');

INSERT OR IGNORE INTO barbers(id,name,active,sort,created_at) VALUES
  ('idan','עידן טל',1,1,0);

-- TODO(Idan): confirm durations, buffers and prices.
INSERT OR IGNORE INTO services(id,name,duration_min,buffer_min,price_agorot,active,sort) VALUES
  ('haircut','תספורת גברים',40,5,NULL,1,1),
  ('haircut-beard','תספורת + זקן',60,5,NULL,1,2),
  ('beard','עיצוב וטיפוח זקן',30,5,NULL,1,3),
  ('facial','טיפול פנים לגבר',30,5,NULL,1,4),
  ('kids','תספורת ילדים / נוער',30,5,NULL,1,5),
  ('styling','סטיילינג והדרכה אישית',45,5,NULL,1,6);

INSERT OR IGNORE INTO barber_services(barber_id,service_id)
  SELECT 'idan', id FROM services;

-- weekday 0=Sun 1=Mon 2=Tue 3=Wed 4=Thu 5=Fri 6=Sat; minutes from midnight.
INSERT INTO working_hours(barber_id,weekday,start_min,end_min)
  SELECT NULL,0,600,1110 WHERE NOT EXISTS (SELECT 1 FROM working_hours);
INSERT INTO working_hours(barber_id,weekday,start_min,end_min) VALUES
  (NULL,2,600,1110),(NULL,3,600,1110),(NULL,4,600,1110),(NULL,5,540,780);
-- Mon (1) and Sat (6): no rows = closed.
