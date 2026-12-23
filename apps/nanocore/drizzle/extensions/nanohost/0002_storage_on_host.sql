-- What the Host had of a storage when Core last admitted it for another Sandbox. Both are empty until then.
ALTER TABLE `worker_storage_bindings` ADD COLUMN `inspected_generation` integer;
--> statement-breakpoint
ALTER TABLE `worker_storage_bindings` ADD COLUMN `inspected_layout_digest` text;
