-- Enforce single-Workspace ownership on control_workspaces, permission_decisions, vault_use_records, and audit_events, and drop unused zero-writer tables (scope-moves-1224).
CREATE TRIGGER `control_workspaces_single_owner_insert` BEFORE INSERT ON `control_workspaces`
WHEN EXISTS (SELECT 1 FROM `control_workspaces` WHERE `id` IS NOT NEW.`id`)
BEGIN SELECT RAISE(ABORT, 'Workspace control_workspaces allows only one Workspace id per database.'); END;
--> statement-breakpoint
CREATE TRIGGER `control_workspaces_owner_id_immutable` BEFORE UPDATE OF `id` ON `control_workspaces`
WHEN NEW.`id` IS NOT OLD.`id`
BEGIN SELECT RAISE(ABORT, 'Workspace control_workspaces id is immutable.'); END;
--> statement-breakpoint
CREATE TRIGGER `permission_decisions_workspace_owner_insert` BEFORE INSERT ON `permission_decisions`
WHEN NEW.`owner_scope` IS NOT 'workspace'
  OR NEW.`workspace_id` IS NULL
  OR NOT EXISTS (SELECT 1 FROM `control_workspaces` WHERE `id` = NEW.`workspace_id`)
BEGIN SELECT RAISE(ABORT, 'Workspace permission_decisions must belong to the owning Workspace.'); END;
--> statement-breakpoint
CREATE TRIGGER `permission_decisions_workspace_owner_update` BEFORE UPDATE OF `owner_scope`, `workspace_id` ON `permission_decisions`
WHEN NEW.`owner_scope` IS NOT 'workspace'
  OR NEW.`workspace_id` IS NULL
  OR NOT EXISTS (SELECT 1 FROM `control_workspaces` WHERE `id` = NEW.`workspace_id`)
BEGIN SELECT RAISE(ABORT, 'Workspace permission_decisions must belong to the owning Workspace.'); END;
--> statement-breakpoint
CREATE TRIGGER `vault_use_records_workspace_owner_insert` BEFORE INSERT ON `vault_use_records`
WHEN NEW.`owner_scope` IS NOT 'workspace'
  OR NEW.`workspace_id` IS NULL
  OR NOT EXISTS (SELECT 1 FROM `control_workspaces` WHERE `id` = NEW.`workspace_id`)
BEGIN SELECT RAISE(ABORT, 'Workspace vault_use_records must belong to the owning Workspace.'); END;
--> statement-breakpoint
CREATE TRIGGER `vault_use_records_workspace_owner_update` BEFORE UPDATE OF `owner_scope`, `workspace_id` ON `vault_use_records`
WHEN NEW.`owner_scope` IS NOT 'workspace'
  OR NEW.`workspace_id` IS NULL
  OR NOT EXISTS (SELECT 1 FROM `control_workspaces` WHERE `id` = NEW.`workspace_id`)
BEGIN SELECT RAISE(ABORT, 'Workspace vault_use_records must belong to the owning Workspace.'); END;
--> statement-breakpoint
CREATE TRIGGER `audit_events_workspace_owner_insert` BEFORE INSERT ON `audit_events`
WHEN NEW.`workspace_id` IS NULL
  OR NOT EXISTS (SELECT 1 FROM `control_workspaces` WHERE `id` = NEW.`workspace_id`)
  OR (
    NEW.`notebook_admission_json` IS NOT NULL
    AND (
      NOT json_valid(NEW.`notebook_admission_json`)
      OR json_extract(NEW.`notebook_admission_json`, '$.ownerScope.kind') IS NOT 'workspace'
      OR json_extract(NEW.`notebook_admission_json`, '$.ownerScope.workspaceId') IS NOT NEW.`workspace_id`
    )
  )
  OR (
    NEW.`supply_publication_json` IS NOT NULL
    AND (
      NOT json_valid(NEW.`supply_publication_json`)
      OR json_extract(NEW.`supply_publication_json`, '$.scope.kind') IS NOT 'workspace'
      OR json_extract(NEW.`supply_publication_json`, '$.scope.workspaceId') IS NOT NEW.`workspace_id`
    )
  )
BEGIN SELECT RAISE(ABORT, 'Workspace audit_events must belong to the owning Workspace.'); END;
--> statement-breakpoint
CREATE TRIGGER `audit_events_workspace_owner_update` BEFORE UPDATE OF `workspace_id`, `notebook_admission_json`, `supply_publication_json` ON `audit_events`
WHEN NEW.`workspace_id` IS NULL
  OR NOT EXISTS (SELECT 1 FROM `control_workspaces` WHERE `id` = NEW.`workspace_id`)
  OR (
    NEW.`notebook_admission_json` IS NOT NULL
    AND (
      NOT json_valid(NEW.`notebook_admission_json`)
      OR json_extract(NEW.`notebook_admission_json`, '$.ownerScope.kind') IS NOT 'workspace'
      OR json_extract(NEW.`notebook_admission_json`, '$.ownerScope.workspaceId') IS NOT NEW.`workspace_id`
    )
  )
  OR (
    NEW.`supply_publication_json` IS NOT NULL
    AND (
      NOT json_valid(NEW.`supply_publication_json`)
      OR json_extract(NEW.`supply_publication_json`, '$.scope.kind') IS NOT 'workspace'
      OR json_extract(NEW.`supply_publication_json`, '$.scope.workspaceId') IS NOT NEW.`workspace_id`
    )
  )
BEGIN SELECT RAISE(ABORT, 'Workspace audit_events must belong to the owning Workspace.'); END;
--> statement-breakpoint
DROP TABLE IF EXISTS `workspace_capture_records`;
--> statement-breakpoint
DROP TABLE IF EXISTS `resolved_agent_setups`;
--> statement-breakpoint
DROP TABLE IF EXISTS `backend_workspace_handles`;
