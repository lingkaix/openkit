-- Appended additive migration (ENG-FORMAT-OCP-1220, capability-gaps-1223 row 22):
-- the digests of the two credentials with which the Worker of one attempt reaches Core, never their values.
ALTER TABLE `scheduler_execution_attempts` ADD COLUMN `loopback_digests_json` text CHECK (
  `loopback_digests_json` IS NULL OR (
    json_valid(`loopback_digests_json`)
    AND json_type(`loopback_digests_json`) = 'array'
    AND json_array_length(`loopback_digests_json`) = 2
  )
);
