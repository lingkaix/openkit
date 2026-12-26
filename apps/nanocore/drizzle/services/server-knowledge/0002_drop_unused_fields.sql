DROP TABLE `receipt_prune_horizon`;
--> statement-breakpoint
ALTER TABLE `idempotency_requests` DROP COLUMN `receipt_seq`;
