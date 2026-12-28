DROP INDEX IF EXISTS `goal_versions_goal`;
--> statement-breakpoint
DROP TABLE IF EXISTS `goal_plan_versions`;
--> statement-breakpoint
UPDATE `control_threads`
SET `task_instances_json` = (
  SELECT COALESCE(json_group_object(
    j.key,
    CASE
      WHEN json_extract(j.value, '$.parent.kind') = 'goal'
        AND json_extract(j.value, '$.parent.goalId') IN (
          SELECT `goal_id` FROM `goals`
          WHERE json_type(`payload_json`, '$.activePlanVersionId') IS NOT NULL
             OR json_type(`payload_json`, '$.proposedPlanVersionId') IS NOT NULL
        )
        AND json_extract(j.value, '$.state') IN ('Blocked', 'Active', 'Stopping')
      THEN json_set(
        j.value,
        '$.state', 'Cancelled',
        '$.target_terminal', 'Cancelled',
        '$.terminalReason', 'Pre-board Goal ended on upgrade.',
        '$.revision', COALESCE(json_extract(j.value, '$.revision'), 1) + 1
      )
      ELSE json(j.value)
    END
  ), '{}')
  FROM json_each(`control_threads`.`task_instances_json`) AS j
)
WHERE `task_instances_json` <> '{}'
  AND EXISTS (
    SELECT 1 FROM json_each(`control_threads`.`task_instances_json`) AS j
    WHERE json_extract(j.value, '$.parent.kind') = 'goal'
      AND json_extract(j.value, '$.parent.goalId') IN (
        SELECT `goal_id` FROM `goals`
        WHERE json_type(`payload_json`, '$.activePlanVersionId') IS NOT NULL
           OR json_type(`payload_json`, '$.proposedPlanVersionId') IS NOT NULL
      )
      AND json_extract(j.value, '$.state') IN ('Blocked', 'Active', 'Stopping')
  );
--> statement-breakpoint
UPDATE `control_threads`
SET `agent_scopes_json` = (
  SELECT COALESCE(json_group_object(
    j.key,
    CASE
      WHEN json_extract(j.value, '$.state') IN ('Active', 'Stopping')
        AND json_extract(j.value, '$.active_turn_id') IS NULL
        AND (
          (json_extract(j.value, '$.scope_kind') = 'goal'
            AND json_extract(j.value, '$.scope_ref') IN (
              SELECT `goal_id` FROM `goals`
              WHERE json_type(`payload_json`, '$.activePlanVersionId') IS NOT NULL
                 OR json_type(`payload_json`, '$.proposedPlanVersionId') IS NOT NULL
            ))
          OR (json_extract(j.value, '$.scope_kind') = 'task'
            AND json_extract(j.value, '$.scope_ref') IN (
              SELECT `thread_id` FROM `goal_card_tasks`
              WHERE `goal_id` IN (
                SELECT `goal_id` FROM `goals`
                WHERE json_type(`payload_json`, '$.activePlanVersionId') IS NOT NULL
                   OR json_type(`payload_json`, '$.proposedPlanVersionId') IS NOT NULL
              )
            ))
        )
      THEN json_set(
        j.value,
        '$.state', 'Stopped',
        '$.active_turn_id', NULL,
        '$.revision', COALESCE(json_extract(j.value, '$.revision'), 1) + 1
      )
      ELSE json(j.value)
    END
  ), '{}')
  FROM json_each(`control_threads`.`agent_scopes_json`) AS j
)
WHERE `agent_scopes_json` <> '{}'
  AND EXISTS (
    SELECT 1 FROM json_each(`control_threads`.`agent_scopes_json`) AS j
    WHERE json_extract(j.value, '$.state') IN ('Active', 'Stopping')
      AND json_extract(j.value, '$.active_turn_id') IS NULL
      AND (
        (json_extract(j.value, '$.scope_kind') = 'goal'
          AND json_extract(j.value, '$.scope_ref') IN (
            SELECT `goal_id` FROM `goals`
            WHERE json_type(`payload_json`, '$.activePlanVersionId') IS NOT NULL
               OR json_type(`payload_json`, '$.proposedPlanVersionId') IS NOT NULL
          ))
        OR (json_extract(j.value, '$.scope_kind') = 'task'
          AND json_extract(j.value, '$.scope_ref') IN (
            SELECT `thread_id` FROM `goal_card_tasks`
            WHERE `goal_id` IN (
              SELECT `goal_id` FROM `goals`
              WHERE json_type(`payload_json`, '$.activePlanVersionId') IS NOT NULL
                 OR json_type(`payload_json`, '$.proposedPlanVersionId') IS NOT NULL
            )
          ))
      )
  );
--> statement-breakpoint
CREATE TEMP TABLE `_mig_0009_contradictory_gate_guard` (
	`contradictory_pending_goal_request_not_allowed` integer NOT NULL CHECK (`contradictory_pending_goal_request_not_allowed` = 1)
);
--> statement-breakpoint
INSERT INTO `_mig_0009_contradictory_gate_guard`
SELECT 0
FROM `pending_requests`
WHERE `state` = 'pending'
  AND `kind` = 'approval'
  AND `server_id` IS NULL
  AND json_extract(`governed_intent_json`, '$.operation') IN ('goal.plan.approve', 'goal.completion.accept')
  AND json_extract(`governed_intent_json`, '$.goalId') IN (
    SELECT `goal_id` FROM `goals`
    WHERE json_type(`payload_json`, '$.activePlanVersionId') IS NOT NULL
       OR json_type(`payload_json`, '$.proposedPlanVersionId') IS NOT NULL
  )
  AND NOT (
    `claim` = 'unclaimed'
    AND `disposition` IS NULL
    AND `execution_call_id` IS NULL
    AND `held_result_json` IS NULL
  )
LIMIT 1;
--> statement-breakpoint
DROP TABLE `_mig_0009_contradictory_gate_guard`;
--> statement-breakpoint
UPDATE `pending_requests`
SET `state` = 'ended',
    `resolution` = 'denied',
    `ending` = 'invalidated',
    `invalidating_event` = 'goal-cancelled',
    `ending_actor_kind` = 'system',
    `ending_actor_id` = 'openkit-migration',
    `ended_at` = COALESCE(`ended_at`, `updated_at`),
    `claim` = 'finished',
    `disposition` = 'denied-not-executed',
    `disposition_reason` = 'goal-cancelled'
WHERE `state` = 'pending'
  AND `kind` = 'approval'
  AND `server_id` IS NULL
  AND `claim` = 'unclaimed'
  AND `disposition` IS NULL
  AND `execution_call_id` IS NULL
  AND `held_result_json` IS NULL
  AND json_extract(`governed_intent_json`, '$.operation') IN ('goal.plan.approve', 'goal.completion.accept')
  AND json_extract(`governed_intent_json`, '$.goalId') IN (
    SELECT `goal_id` FROM `goals`
    WHERE json_type(`payload_json`, '$.activePlanVersionId') IS NOT NULL
       OR json_type(`payload_json`, '$.proposedPlanVersionId') IS NOT NULL
  );
--> statement-breakpoint
DELETE FROM `goal_card_tasks`
WHERE `goal_id` IN (
  SELECT `goal_id` FROM `goals`
  WHERE json_type(`payload_json`, '$.activePlanVersionId') IS NOT NULL
     OR json_type(`payload_json`, '$.proposedPlanVersionId') IS NOT NULL
);
--> statement-breakpoint
DELETE FROM `goal_cards`
WHERE `goal_id` IN (
  SELECT `goal_id` FROM `goals`
  WHERE json_type(`payload_json`, '$.activePlanVersionId') IS NOT NULL
     OR json_type(`payload_json`, '$.proposedPlanVersionId') IS NOT NULL
);
--> statement-breakpoint
DELETE FROM `goals`
WHERE json_type(`payload_json`, '$.activePlanVersionId') IS NOT NULL
   OR json_type(`payload_json`, '$.proposedPlanVersionId') IS NOT NULL;
--> statement-breakpoint
CREATE TABLE `agent_deliveries` (
	`schema_version` integer DEFAULT 1 NOT NULL,
	`occurrence_id` text PRIMARY KEY NOT NULL,
	`recipient_thread_id` text NOT NULL,
	`state` text NOT NULL,
	`request_digest` text NOT NULL,
	`payload_json` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `agent_deliveries_recipient_state` ON `agent_deliveries` (`recipient_thread_id`, `state`);
