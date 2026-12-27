DROP INDEX IF EXISTS `vault_use_records_open_stop_wish_idx`;
--> statement-breakpoint
CREATE INDEX `vault_use_records_open_stop_wish_idx` ON `vault_use_records` (`launch_id`) WHERE `stop_requested_at` IS NOT NULL AND `holder_ended_at` IS NULL;
