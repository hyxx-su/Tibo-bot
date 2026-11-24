ALTER TABLE news_subscriptions ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1));
-- 이전 버전은 명시적 중지와 삭제된 전용 채널을 NULL로 저장했다.
UPDATE news_subscriptions SET enabled=0 WHERE channel_id IS NULL;
