-- Enforce user owner invariants on User permission_decisions and audit_events (scope-moves-1224).
CREATE TRIGGER `permission_decisions_user_owner_insert` BEFORE INSERT ON `permission_decisions`
WHEN NEW.`owner_scope` IS NOT 'user' OR NEW.`workspace_id` IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'User permission_decisions requires user owner_scope and null workspace_id.'); END;
--> statement-breakpoint
CREATE TRIGGER `permission_decisions_user_owner_update` BEFORE UPDATE OF `owner_scope`, `workspace_id` ON `permission_decisions`
WHEN NEW.`owner_scope` IS NOT 'user' OR NEW.`workspace_id` IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'User permission_decisions requires user owner_scope and null workspace_id.'); END;
--> statement-breakpoint
CREATE TRIGGER `audit_events_user_owner_insert` BEFORE INSERT ON `audit_events`
WHEN NEW.`workspace_id` IS NOT NULL OR (
  NEW.`notebook_admission_json` IS NOT NULL
  AND (
    NOT json_valid(NEW.`notebook_admission_json`)
    OR json_extract(NEW.`notebook_admission_json`, '$.ownerScope.kind') IS NOT 'user'
  )
)
BEGIN SELECT RAISE(ABORT, 'User audit_events requires null workspace_id and user notebook scope.'); END;
--> statement-breakpoint
CREATE TRIGGER `audit_events_user_owner_update` BEFORE UPDATE OF `workspace_id`, `notebook_admission_json` ON `audit_events`
WHEN NEW.`workspace_id` IS NOT NULL OR (
  NEW.`notebook_admission_json` IS NOT NULL
  AND (
    NOT json_valid(NEW.`notebook_admission_json`)
    OR json_extract(NEW.`notebook_admission_json`, '$.ownerScope.kind') IS NOT 'user'
  )
)
BEGIN SELECT RAISE(ABORT, 'User audit_events requires null workspace_id and user notebook scope.'); END;
