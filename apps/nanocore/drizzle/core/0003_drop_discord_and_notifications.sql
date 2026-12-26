-- Pre-freeze retirement of Discord pairing/disclosure tables, notification delivery tables,
-- and channel.inbound idempotency receipts (20261226-channels_are_clients_of_core).
DROP TABLE IF EXISTS `notification_delivery_attempts`;
--> statement-breakpoint
DROP TABLE IF EXISTS `notification_attention`;
--> statement-breakpoint
DROP TABLE IF EXISTS `channel_disclosures`;
--> statement-breakpoint
DROP TABLE IF EXISTS `channel_pairing_challenges`;
--> statement-breakpoint
DROP TABLE IF EXISTS `channel_account_bindings`;
--> statement-breakpoint
DELETE FROM `idempotency_requests` WHERE `command_name` = 'channel.inbound';
--> statement-breakpoint
CREATE TABLE `idempotency_requests_next` (
  `request_key` text PRIMARY KEY NOT NULL,
  `command_name` text NOT NULL,
  `request_id` text NOT NULL,
  `scope_json` text NOT NULL,
  `input_hash` text NOT NULL,
  `response_kind` text NOT NULL,
  `response_id` text NOT NULL,
  `response_json` text,
  `created_at` text NOT NULL,
  `expires_at` text,
  `acknowledged_at` text,
  `receipt_seq` integer,
  `schema_version` integer DEFAULT 1 NOT NULL,
  CHECK ((command_name = 'relay-pairing-audit' AND response_kind = 'storage-receipt' AND expires_at IS NULL)
    OR (command_name IN ('admit-thread', 'admit-turn', 'settle-turn', 'admit-call', 'settle-call', 'settle-usage') AND response_kind = 'storage-receipt' AND expires_at IS NULL)
    OR (command_name IN ('fence-vault-epoch', 'workspace.backup-restore', 'workspace.lifecycle-delete') AND response_kind = 'storage-receipt' AND expires_at IS NULL)
    OR (command_name = 'core-write.receipt' AND ((acknowledged_at IS NULL AND expires_at IS NULL) OR (acknowledged_at IS NOT NULL AND expires_at IS NOT NULL)))
    OR (command_name NOT IN ('relay-pairing-audit', 'admit-thread', 'admit-turn', 'settle-turn', 'admit-call', 'settle-call', 'settle-usage', 'fence-vault-epoch', 'workspace.backup-restore', 'workspace.lifecycle-delete', 'core-write.receipt') AND expires_at IS NOT NULL))
);
--> statement-breakpoint
INSERT INTO `idempotency_requests_next` (
  `request_key`, `command_name`, `request_id`, `scope_json`, `input_hash`,
  `response_kind`, `response_id`, `response_json`, `created_at`, `expires_at`,
  `acknowledged_at`, `receipt_seq`, `schema_version`
)
SELECT
  `request_key`, `command_name`, `request_id`, `scope_json`, `input_hash`,
  `response_kind`, `response_id`, `response_json`, `created_at`, `expires_at`,
  `acknowledged_at`, `receipt_seq`, `schema_version`
FROM `idempotency_requests`;
--> statement-breakpoint
DROP TABLE `idempotency_requests`;
--> statement-breakpoint
ALTER TABLE `idempotency_requests_next` RENAME TO `idempotency_requests`;
--> statement-breakpoint
CREATE INDEX `command_receipts_pending_target_idx` ON `idempotency_requests` (coalesce(json_extract(scope_json,'$.approvalRequestId'),json_extract(scope_json,'$.userInputRequestId'),json_extract(scope_json,'$.pendingRequestId')));
