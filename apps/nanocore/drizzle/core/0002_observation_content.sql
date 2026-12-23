-- Appended additive migration (ENG-FORMAT-OCP-1220, CR-OBSERVATION-LIMITS-1223):
-- the bytes of one part of announced content, beside the record that proves them.
ALTER TABLE `control_work_observations` ADD COLUMN `content` blob;
