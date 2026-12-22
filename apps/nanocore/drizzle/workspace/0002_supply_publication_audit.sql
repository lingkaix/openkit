-- Appended additive migration (ENG-FORMAT-OCP-1220, CR-SUPPLY-REPLAY-1222):
-- carry versioned per-target Supply publication proof on Workspace audit_events rows.
ALTER TABLE `audit_events` ADD COLUMN `supply_publication_json` text CHECK (
  `supply_publication_json` IS NULL OR (
    json_valid(`supply_publication_json`)
    AND json_type(`supply_publication_json`) = 'object'
    AND json_extract(`supply_publication_json`, '$.version') = 1
  )
);
--> statement-breakpoint
CREATE INDEX `audit_events_supply_publication_idx`
  ON `audit_events` (`workspace_id`, `outcome`, `resource_revision`, `audit_event_id`)
  WHERE `supply_publication_json` IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `audit_events_supply_admission_unique_idx`
  ON `audit_events` (json_extract(`supply_publication_json`, '$.admissionAuditEventId'))
  WHERE `supply_publication_json` IS NOT NULL;
