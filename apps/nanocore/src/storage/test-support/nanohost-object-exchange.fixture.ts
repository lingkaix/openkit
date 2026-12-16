import { mutateAdmittedTestNanoHost } from '../../test-support/admitted-nanohost.js';
import type { CoreDb } from '../db.js';

export function readDesiredObjectSecretEvidenceRow(coreDb: CoreDb, objectId: string) {
  return coreDb.sqlite
    .prepare('SELECT spec_json, settlement_meta_json FROM host_desired_objects WHERE object_id = ?')
    .get(objectId) as { spec_json: string; settlement_meta_json: string | null } | undefined;
}

export function countHostObjectBlobs(coreDb: CoreDb): number {
  return (
    coreDb.sqlite.prepare('SELECT COUNT(*) AS c FROM host_object_blobs').get() as { c: number }
  ).c;
}

export function readDesiredObjectSpecJson(coreDb: CoreDb, objectId: string) {
  return coreDb.sqlite
    .prepare('SELECT spec_json FROM host_desired_objects WHERE object_id = ?')
    .get(objectId) as { spec_json: string } | undefined;
}

export function seedStoppedSandboxRuntimeRecord(
  coreDb: CoreDb,
  input: {
    readonly sandboxRuntimeId: string;
    readonly originPhysicalEpoch: string;
    readonly sandboxBindingRef: string;
    readonly imageDigest: string;
    readonly stoppedAt: string;
    readonly stopRequestId: string;
  }
) {
  return mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
    sqlite
      .prepare(
        `INSERT INTO sandbox_runtime_records (
          sandbox_runtime_id, runtime_target_id, origin_physical_epoch, sandbox_binding_ref,
          sandbox_integration_binding_ref, sandbox_compatibility_key, image_digest, environment_class,
          max_open_sessions, max_harnesses, max_active_turns, lifecycle_state, health_state,
          drain_state, cleanup_state, created_at, updated_at, idle_expires_at, stop_request_id
        ) VALUES (?, 'host-1', ?, ?, 'int-a9b', 'compat', ?, 'shared-worker',
          2, 2, 1, 'stopped', 'ready', 'accepting', 'clean', ?, ?, ?, ?)`
      )
      .run(
        input.sandboxRuntimeId,
        input.originPhysicalEpoch,
        input.sandboxBindingRef,
        input.imageDigest,
        input.stoppedAt,
        input.stoppedAt,
        input.stoppedAt,
        input.stopRequestId
      );
  });
}
