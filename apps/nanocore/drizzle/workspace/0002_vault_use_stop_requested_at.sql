-- Appended additive migration (credential-withdraw-modes-1224):
-- record an open emergency withdrawal stop wish on Workspace vault_use_records; cleared once stop is proved.
ALTER TABLE `vault_use_records` ADD COLUMN `stop_requested_at` text CHECK (
  `stop_requested_at` IS NULL OR length(`stop_requested_at`) > 0
);
--> statement-breakpoint
CREATE INDEX `vault_use_records_open_stop_wish_idx`
  ON `vault_use_records` (`launch_id`)
  WHERE `stop_requested_at` IS NOT NULL;
