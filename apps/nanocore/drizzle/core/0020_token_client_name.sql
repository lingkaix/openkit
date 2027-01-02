-- Optional self-declared client name shown at browser sign-in consent and carried on rotation.
ALTER TABLE `openkit_access_tokens` ADD COLUMN `client_name` text;
