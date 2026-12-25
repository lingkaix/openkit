-- Appended additive migration (dg02-audit-chain):
-- record who handed on the work to a non-User actor on Workspace audit_events rows; evidence only, grants nothing.
ALTER TABLE `audit_events` ADD COLUMN `delegated_by_json` text CHECK (
  `delegated_by_json` IS NULL OR (
    json_valid(`delegated_by_json`)
    AND json_type(`delegated_by_json`) = 'array'
    AND json_array_length(`delegated_by_json`) BETWEEN 1 AND 8
  )
);
