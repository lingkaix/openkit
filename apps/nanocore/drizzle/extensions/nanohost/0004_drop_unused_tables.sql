-- Drop zero-writer NanoHost extension tables before v0.2.0 (scope-moves-1224).
DROP TABLE IF EXISTS `harness_handle_image_digests`;
--> statement-breakpoint
DROP TABLE IF EXISTS `worker_control_rejected_evidence`;
