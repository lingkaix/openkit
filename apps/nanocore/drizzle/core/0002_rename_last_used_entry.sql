-- Align Token last-used column with entry terminology (20261226-channels_are_clients_of_core).
ALTER TABLE `openkit_access_tokens` RENAME COLUMN `last_used_channel` TO `last_used_entry`;
