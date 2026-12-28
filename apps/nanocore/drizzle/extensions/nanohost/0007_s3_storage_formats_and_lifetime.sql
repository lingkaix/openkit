ALTER TABLE `worker_control_records` ADD COLUMN `event_kind` text;
--> statement-breakpoint
ALTER TABLE `worker_control_records` ADD COLUMN `observation_id` text;
--> statement-breakpoint
ALTER TABLE `worker_control_records` ADD COLUMN `chunk_ordinal` integer CHECK (`chunk_ordinal` IS NULL OR `chunk_ordinal` >= 0);
--> statement-breakpoint
ALTER TABLE `worker_control_records` ADD COLUMN `terminal_outcome` text;
--> statement-breakpoint
CREATE INDEX `idx_worker_control_records_settled` ON `worker_control_records` (`launch_id`, `package_snapshot_id`, `operation`);
