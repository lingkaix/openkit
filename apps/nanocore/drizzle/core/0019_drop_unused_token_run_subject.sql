CREATE TEMP TABLE access_token_run_subject_check (violations INTEGER NOT NULL CHECK (violations = 0));
--> statement-breakpoint
INSERT INTO access_token_run_subject_check SELECT EXISTS (SELECT 1 FROM openkit_access_tokens WHERE run_subject_json IS NOT NULL);
--> statement-breakpoint
DROP TABLE access_token_run_subject_check;
--> statement-breakpoint
DROP INDEX `openkit_access_tokens_live_run_idx`;
--> statement-breakpoint
DROP INDEX `openkit_access_tokens_run_idx`;
--> statement-breakpoint
DROP INDEX `openkit_access_tokens_plan_idx`;
--> statement-breakpoint
ALTER TABLE `openkit_access_tokens` DROP COLUMN `run_subject_json`;
