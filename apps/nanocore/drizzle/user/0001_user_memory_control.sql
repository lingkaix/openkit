-- Appended additive migration (ENG-FORMAT-OCP-1220, CR-MEMORY-DECISION-1222):
-- authoritative User Memory published head and immutable Proposal + ordered Review control rows.
CREATE TABLE `user_memory_heads` (
	`user_id` text PRIMARY KEY NOT NULL,
	`knowledge_base_id` text NOT NULL,
	`notebook_commit` text NOT NULL,
	`schema_version` integer DEFAULT 1 NOT NULL CHECK (`schema_version` = 1),
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `user_memory_proposals` (
	`user_id` text NOT NULL,
	`proposal_id` text PRIMARY KEY NOT NULL,
	`proposal_digest` text NOT NULL,
	`base_revision` text NOT NULL,
	`candidate_revision` text NOT NULL,
	`content_digest` text NOT NULL,
	`record_json` text NOT NULL CHECK (json_valid(`record_json`) AND json_type(`record_json`) = 'object'),
	`reviews_json` text NOT NULL CHECK (json_valid(`reviews_json`) AND json_type(`reviews_json`) = 'array'),
	`schema_version` integer DEFAULT 1 NOT NULL CHECK (`schema_version` = 1),
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `user_memory_proposals_user_idx` ON `user_memory_proposals` (`user_id`, `created_at`, `proposal_id`);
