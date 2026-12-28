ALTER TABLE `permission_decisions` ADD COLUMN `consumption_count` integer DEFAULT 0 NOT NULL CHECK (`consumption_count` >= 0);
--> statement-breakpoint
CREATE TABLE `policy_statement_uses` (
  `decision_id` text NOT NULL REFERENCES `permission_decisions`(`decision_id`),
  `ordinal` integer NOT NULL CHECK (`ordinal` >= 0),
  `statement_id` text NOT NULL,
  `statement_digest` text NOT NULL,
  `grant_id` text,
  `use_no` integer NOT NULL CHECK (`use_no` > 0),
  PRIMARY KEY (`decision_id`, `ordinal`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `standing_use` ON `policy_statement_uses` (`statement_id`, `statement_digest`, `use_no`) WHERE `grant_id` IS NULL;
--> statement-breakpoint
ALTER TABLE `capability_calls` ADD COLUMN `policy_snapshot_id` text;
--> statement-breakpoint
ALTER TABLE `capability_calls` ADD COLUMN `admission_decision_id` text;
--> statement-breakpoint
CREATE INDEX `idx_capability_calls_admission_decision` ON `capability_calls` (`admission_decision_id`) WHERE `admission_decision_id` IS NOT NULL;
--> statement-breakpoint
CREATE TABLE `call_route_entries` (
  `call_id` text NOT NULL REFERENCES `capability_calls`(`call_id`),
  `ordinal` integer NOT NULL CHECK (`ordinal` >= 0),
  `kind` text NOT NULL CHECK (`kind` IN ('attempt', 'unavailable')),
  `route_member_id` text NOT NULL,
  `outcome` text,
  `source_ref` text,
  PRIMARY KEY (`call_id`, `ordinal`)
);
--> statement-breakpoint
CREATE TABLE `token_workspaces` (
  `token_id` text NOT NULL REFERENCES `openkit_access_tokens`(`token_id`) ON DELETE CASCADE,
  `workspace_id` text NOT NULL CHECK (length(`workspace_id`) > 0 AND trim(`workspace_id`) = `workspace_id`),
  PRIMARY KEY (`token_id`, `workspace_id`)
);
--> statement-breakpoint
INSERT INTO `token_workspaces` (`token_id`, `workspace_id`)
SELECT
  `t`.`token_id`,
  NULL
FROM `openkit_access_tokens` AS `t`
WHERE NOT (
  `t`.`scope` IN ('server-admin', 'user', 'workspace', 'workspace-readonly')
  AND `t`.`workspace_ids_json` IS NOT NULL
  AND json_valid(`t`.`workspace_ids_json`)
  AND json_type(`t`.`workspace_ids_json`) = 'array'
  AND NOT EXISTS (
    SELECT 1
    FROM json_each(
      CASE
        WHEN json_valid(`t`.`workspace_ids_json`) AND json_type(`t`.`workspace_ids_json`) = 'array'
          THEN `t`.`workspace_ids_json`
        ELSE '[]'
      END
    ) AS `e`
    WHERE `e`.`type` <> 'text'
      OR length(`e`.`value`) = 0
      OR trim(`e`.`value`) <> `e`.`value`
  )
  AND (
    SELECT count(*)
    FROM json_each(
      CASE
        WHEN json_valid(`t`.`workspace_ids_json`) AND json_type(`t`.`workspace_ids_json`) = 'array'
          THEN `t`.`workspace_ids_json`
        ELSE '[]'
      END
    )
  ) = (
    SELECT count(DISTINCT `e`.`value`)
    FROM json_each(
      CASE
        WHEN json_valid(`t`.`workspace_ids_json`) AND json_type(`t`.`workspace_ids_json`) = 'array'
          THEN `t`.`workspace_ids_json`
        ELSE '[]'
      END
    ) AS `e`
  )
  AND (
    (`t`.`scope` IN ('server-admin', 'user') AND json_array_length(`t`.`workspace_ids_json`) = 0)
    OR (
      `t`.`scope` IN ('workspace', 'workspace-readonly')
      AND json_array_length(`t`.`workspace_ids_json`) > 0
    )
  )
  AND (
    `t`.`principal_ref_json` IS NULL
    OR NOT json_valid(`t`.`principal_ref_json`)
    OR json_type(`t`.`principal_ref_json`, '$.channel') <> 'object'
    OR (
      `t`.`scope` <> 'server-admin'
      AND NOT EXISTS (
        SELECT 1
        FROM json_each(
          CASE
            WHEN json_valid(`t`.`workspace_ids_json`) AND json_type(`t`.`workspace_ids_json`) = 'array'
              THEN `t`.`workspace_ids_json`
            ELSE '[]'
          END
        ) AS `e`
        WHERE `e`.`value` NOT GLOB 'ws_[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[57][0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'
      )
    )
  )
)
UNION ALL
SELECT
  `t`.`token_id`,
  `e`.`value`
FROM `openkit_access_tokens` AS `t`
JOIN json_each(
  CASE
    WHEN json_valid(`t`.`workspace_ids_json`) AND json_type(`t`.`workspace_ids_json`) = 'array'
      THEN `t`.`workspace_ids_json`
    ELSE '[]'
  END
) AS `e`
WHERE `t`.`scope` IN ('workspace', 'workspace-readonly');
--> statement-breakpoint
ALTER TABLE `openkit_access_tokens` DROP COLUMN `workspace_ids_json`;
--> statement-breakpoint
CREATE INDEX `idx_idempotency_requests_due` ON `idempotency_requests` (`expires_at`, `request_key`) WHERE `expires_at` IS NOT NULL;
