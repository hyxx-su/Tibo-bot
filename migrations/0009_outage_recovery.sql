CREATE TABLE IF NOT EXISTS tibo_page_recovery (
  id INTEGER PRIMARY KEY CHECK(id=1), cursor TEXT NOT NULL, newest TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS briefing_clock (
  id INTEGER PRIMARY KEY CHECK(id=1), scheduled_through INTEGER NOT NULL
);
-- 배포 이전에 정상 발송했거나 수동 복구한 회차를 소급 예약하지 않는다.
INSERT OR IGNORE INTO briefing_clock VALUES(1, ((unixepoch()*1000-41400000)/43200000)*43200000+41400000);
CREATE TABLE IF NOT EXISTS briefing_backlog (
  day TEXT PRIMARY KEY, next_attempt INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS briefing_backlog_due ON briefing_backlog(next_attempt,day);
CREATE TABLE IF NOT EXISTS briefing_source_pages (
  day TEXT NOT NULL, author TEXT NOT NULL, cursor TEXT, candidates TEXT NOT NULL,
  PRIMARY KEY(day,author)
);
CREATE TABLE IF NOT EXISTS briefing_delivery_state (
  day TEXT NOT NULL, channel_id TEXT NOT NULL, signature TEXT NOT NULL DEFAULT '',
  complete INTEGER NOT NULL DEFAULT 0, lease_until INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(day,channel_id)
);
CREATE TABLE IF NOT EXISTS webhook_history_scan (
  channel_id TEXT NOT NULL, delivery_key TEXT NOT NULL, started_at INTEGER NOT NULL, after_id TEXT NOT NULL,
  PRIMARY KEY(channel_id,delivery_key)
);
