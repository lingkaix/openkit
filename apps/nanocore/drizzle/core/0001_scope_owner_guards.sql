-- Enforce server owner invariants on Core permission_decisions, vault_use_records, and audit_events JSON scopes (scope-moves-1224).
CREATE TRIGGER `permission_decisions_core_owner_insert` BEFORE INSERT ON `permission_decisions`
WHEN NEW.`owner_scope` IS NOT 'server'
BEGIN SELECT RAISE(ABORT, 'Core permission_decisions requires server owner_scope.'); END;
--> statement-breakpoint
CREATE TRIGGER `permission_decisions_core_owner_update` BEFORE UPDATE OF `owner_scope` ON `permission_decisions`
WHEN NEW.`owner_scope` IS NOT 'server'
BEGIN SELECT RAISE(ABORT, 'Core permission_decisions requires server owner_scope.'); END;
--> statement-breakpoint
CREATE TRIGGER `vault_use_records_core_owner_insert` BEFORE INSERT ON `vault_use_records`
WHEN NEW.`owner_scope` IS NOT 'server' OR NEW.`workspace_id` IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'Core vault_use_records requires server owner_scope and null workspace_id.'); END;
--> statement-breakpoint
CREATE TRIGGER `vault_use_records_core_owner_update` BEFORE UPDATE OF `owner_scope`, `workspace_id` ON `vault_use_records`
WHEN NEW.`owner_scope` IS NOT 'server' OR NEW.`workspace_id` IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'Core vault_use_records requires server owner_scope and null workspace_id.'); END;
--> statement-breakpoint
CREATE TRIGGER `audit_events_core_owner_insert` BEFORE INSERT ON `audit_events`
WHEN (
  NEW.`notebook_admission_json` IS NOT NULL
  AND (
    NOT json_valid(NEW.`notebook_admission_json`)
    OR json_extract(NEW.`notebook_admission_json`, '$.ownerScope.kind') IS NOT 'server'
  )
) OR (
  NEW.`supply_publication_json` IS NOT NULL
  AND (
    NOT json_valid(NEW.`supply_publication_json`)
    OR json_extract(NEW.`supply_publication_json`, '$.scope.kind') IS NOT 'server'
  )
)
BEGIN SELECT RAISE(ABORT, 'Core audit_events JSON scopes must belong to server.'); END;
--> statement-breakpoint
CREATE TRIGGER `audit_events_core_owner_update` BEFORE UPDATE OF `notebook_admission_json`, `supply_publication_json` ON `audit_events`
WHEN (
  NEW.`notebook_admission_json` IS NOT NULL
  AND (
    NOT json_valid(NEW.`notebook_admission_json`)
    OR json_extract(NEW.`notebook_admission_json`, '$.ownerScope.kind') IS NOT 'server'
  )
) OR (
  NEW.`supply_publication_json` IS NOT NULL
  AND (
    NOT json_valid(NEW.`supply_publication_json`)
    OR json_extract(NEW.`supply_publication_json`, '$.scope.kind') IS NOT 'server'
  )
)
BEGIN SELECT RAISE(ABORT, 'Core audit_events JSON scopes must belong to server.'); END;
