-- Enforce single-App ownership on app_metadata and audit_events (scope-moves-1224).
CREATE TRIGGER `app_metadata_single_owner_insert` BEFORE INSERT ON `app_metadata`
WHEN EXISTS (SELECT 1 FROM `app_metadata` WHERE `app_id` IS NOT NEW.`app_id` OR `workspace_id` IS NOT NEW.`workspace_id`)
BEGIN SELECT RAISE(ABORT, 'Light App app_metadata allows only one (app_id, workspace_id) owner per database.'); END;
--> statement-breakpoint
CREATE TRIGGER `app_metadata_owner_immutable` BEFORE UPDATE OF `app_id`, `workspace_id` ON `app_metadata`
WHEN NEW.`app_id` IS NOT OLD.`app_id` OR NEW.`workspace_id` IS NOT OLD.`workspace_id`
BEGIN SELECT RAISE(ABORT, 'Light App app_metadata app_id and workspace_id are immutable.'); END;
--> statement-breakpoint
CREATE TRIGGER `audit_events_app_owner_insert` BEFORE INSERT ON `audit_events`
WHEN NEW.`workspace_id` IS NULL
  OR NOT EXISTS (SELECT 1 FROM `app_metadata` WHERE `workspace_id` = NEW.`workspace_id`)
  OR NEW.`notebook_admission_json` IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'App audit_events must belong to the owning Workspace and carry no notebook admission.'); END;
--> statement-breakpoint
CREATE TRIGGER `audit_events_app_owner_update` BEFORE UPDATE OF `workspace_id`, `notebook_admission_json` ON `audit_events`
WHEN NEW.`workspace_id` IS NULL
  OR NOT EXISTS (SELECT 1 FROM `app_metadata` WHERE `workspace_id` = NEW.`workspace_id`)
  OR NEW.`notebook_admission_json` IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'App audit_events must belong to the owning Workspace and carry no notebook admission.'); END;
