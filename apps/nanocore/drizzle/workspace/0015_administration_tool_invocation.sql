ALTER TABLE capability_calls ADD COLUMN step_ordinal INTEGER;
--> statement-breakpoint
ALTER TABLE capability_calls ADD COLUMN invocation_input_hash TEXT
  CONSTRAINT capability_calls_invocation_check CHECK (
    (step_ordinal IS NULL AND invocation_input_hash IS NULL)
    OR (
      typeof(step_ordinal) = 'integer' AND step_ordinal BETWEEN 1 AND 9007199254740991
      AND typeof(invocation_input_hash) = 'text'
      AND length(invocation_input_hash) = 71
      AND length(CAST(invocation_input_hash AS BLOB)) = 71
      AND substr(invocation_input_hash, 1, 7) = 'sha256:'
      AND substr(invocation_input_hash, 8) NOT GLOB '*[^0-9a-f]*'
      AND schema_version = 1 AND family = 'workspace'
      AND capability_id = 'administration.configuration.propose'
      AND operation = capability_id
      AND thread_id IS NOT NULL AND turn_id IS NOT NULL
      AND request_id IS NOT NULL AND item_id IS NOT NULL
    )
  );
--> statement-breakpoint
CREATE UNIQUE INDEX capability_calls_turn_step_idx
  ON capability_calls (workspace_id, turn_id, step_ordinal)
  WHERE step_ordinal IS NOT NULL;
