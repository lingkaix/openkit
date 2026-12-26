-- Enforce server owner invariants on Server Knowledge audit_events JSON scopes (scope-moves-1224).
CREATE TRIGGER `audit_events_server_knowledge_owner_insert` BEFORE INSERT ON `audit_events`
WHEN NEW.`notebook_admission_json` IS NOT NULL
  AND (
    NOT json_valid(NEW.`notebook_admission_json`)
    OR json_extract(NEW.`notebook_admission_json`, '$.ownerScope.kind') IS NOT 'server'
  )
BEGIN SELECT RAISE(ABORT, 'Server Knowledge audit_events notebook_admission_json must belong to server.'); END;
--> statement-breakpoint
CREATE TRIGGER `audit_events_server_knowledge_owner_update` BEFORE UPDATE OF `notebook_admission_json` ON `audit_events`
WHEN NEW.`notebook_admission_json` IS NOT NULL
  AND (
    NOT json_valid(NEW.`notebook_admission_json`)
    OR json_extract(NEW.`notebook_admission_json`, '$.ownerScope.kind') IS NOT 'server'
  )
BEGIN SELECT RAISE(ABORT, 'Server Knowledge audit_events notebook_admission_json must belong to server.'); END;
