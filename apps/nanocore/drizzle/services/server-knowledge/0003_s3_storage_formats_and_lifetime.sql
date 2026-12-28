CREATE INDEX `idx_idempotency_requests_due` ON `idempotency_requests` (`expires_at`, `request_key`) WHERE `expires_at` IS NOT NULL;
