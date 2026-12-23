-- Appended additive migration (ENG-FORMAT-OCP-1220, CR-STEER-ACK-1223):
-- the instructions that went to the Worker of one attempt, and what proves that it processed them.
ALTER TABLE `scheduler_execution_attempts` ADD COLUMN `input_obligations_json` text CHECK (
  `input_obligations_json` IS NULL OR (
    json_valid(`input_obligations_json`)
    AND json_type(`input_obligations_json`, '$.inputs') = 'array'
    AND json_extract(`input_obligations_json`, '$.version') = 1
  )
);
