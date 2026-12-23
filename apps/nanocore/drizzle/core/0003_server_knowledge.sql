-- Additive (ENG-FORMAT-OCP-1220): the published head of the server notebook, and its Proposals with
-- the ordered decisions of people.
CREATE TABLE `server_knowledge_heads` (
	`knowledge_base_id` text PRIMARY KEY NOT NULL,
	`notebook_commit` text NOT NULL,
	`scope_schema_digest` text NOT NULL,
	`schema_version` integer DEFAULT 1 NOT NULL CHECK (`schema_version` = 1),
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `server_knowledge_proposals` (
	`proposal_id` text PRIMARY KEY NOT NULL,
	`proposal_digest` text NOT NULL,
	`record_json` text NOT NULL CHECK (json_valid(`record_json`) AND json_type(`record_json`) = 'object'),
	`reviews_json` text NOT NULL CHECK (json_valid(`reviews_json`) AND json_type(`reviews_json`) = 'array'),
	`schema_version` integer DEFAULT 1 NOT NULL CHECK (`schema_version` = 1),
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
