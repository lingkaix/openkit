-- Multiple Harnesses (including of the same compatibility kind) may run in one Sandbox.
DROP INDEX `harness_instance_records_compatibility_idx`;
--> statement-breakpoint
CREATE INDEX `harness_instance_records_sandbox_idx` ON `harness_instance_records` (`sandbox_runtime_id`);
