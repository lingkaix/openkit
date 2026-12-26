DROP TABLE `receipt_prune_horizon`;
--> statement-breakpoint
ALTER TABLE `lifecycle_original_commits` DROP COLUMN `receipt_seq`;
--> statement-breakpoint
ALTER TABLE `idempotency_requests` DROP COLUMN `receipt_seq`;
