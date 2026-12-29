-- Fixed-size service counters. No URLs, user IDs, addresses, request bodies or tokens.
CREATE TABLE service_health (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  errors INTEGER NOT NULL DEFAULT 0,
  slow INTEGER NOT NULL DEFAULT 0,
  delivery INTEGER NOT NULL DEFAULT 0,
  last_check INTEGER NOT NULL DEFAULT 0,
  last_alert INTEGER NOT NULL DEFAULT 0
);
INSERT INTO service_health(id, last_check) VALUES(1, unixepoch() * 1000);
