-- 기존 채널·메시지 ID는 그대로 두고 신규 발송 경로만 기록한다.
CREATE TABLE news_subscriptions (
  guild_id TEXT PRIMARY KEY, channel_id TEXT, accounts TEXT NOT NULL,
  configured_at INTEGER NOT NULL, event_id TEXT NOT NULL
);
CREATE TABLE news_editions (
  day TEXT NOT NULL, author TEXT NOT NULL, result TEXT NOT NULL,
  PRIMARY KEY(day, author)
);
CREATE TABLE news_hooks (
  channel_id TEXT NOT NULL, identity TEXT NOT NULL, lease_until INTEGER NOT NULL,
  PRIMARY KEY(channel_id,identity)
);
CREATE TABLE news_receipts (
  channel_id TEXT NOT NULL, delivery_key TEXT NOT NULL, hook_id TEXT NOT NULL,
  created_at INTEGER NOT NULL, message_id TEXT,
  PRIMARY KEY(channel_id,delivery_key)
);
CREATE TABLE news_source_leases (
  day TEXT NOT NULL, author TEXT NOT NULL, lease_until INTEGER NOT NULL,
  PRIMARY KEY(day,author)
);
