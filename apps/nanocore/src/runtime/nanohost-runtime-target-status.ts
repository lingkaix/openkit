import {
  type NanoHostRuntimeTargetStatusResponse,
  NanoHostRuntimeTargetStatusResponseSchema,
} from '@openkit/app-api-schemas';
import type { OpenKitNanoHostConfig } from '@openkit/config-schema';
import type { CoreMode } from '../config/mode.js';
import type { NanoHostRuntimeTargetRecord } from './nanohost-runtime-target-records.js';

/** Typed off-Main read result accepted by configured NanoHost RuntimeTarget status observation. */
export type NanoHostRuntimeTargetReadResult =
  | { readonly state: 'value'; readonly value: NanoHostRuntimeTargetRecord | null }
  | { readonly state: 'proved-absent' }
  | { readonly state: 'unavailable'; readonly reason?: string | undefined }
  | { readonly state: 'failed-verification'; readonly reason?: string | undefined };

/** Fail-closed configured NanoHost RuntimeTarget observation shared by App API and administration. */
export type NanoHostRuntimeTargetStatusObservation =
  | { readonly ok: true; readonly status: NanoHostRuntimeTargetStatusResponse }
  | {
      readonly ok: false;
      readonly code:
        | 'nanohost_transport_admin_server_mode_required'
        | 'nanohost_transport_storage_unavailable'
        | 'nanohost_transport_config_unavailable'
        | 'nanohost_runtime_target_not_found';
      readonly message: string;
      readonly httpStatus: 404 | 503;
    };

/**
 * Independent async off-Main status observation (W6): never waits on `TargetPublicationBarrier`
 * and never fabricates absence from `unavailable` or `failed-verification`.
 */
export async function readConfiguredNanoHostRuntimeTargetStatusAsync(input: {
  readonly readSnapshot?: (targetId: string) => Promise<NanoHostRuntimeTargetReadResult>;
  readonly mode: CoreMode;
  readonly nanoHostConfig?: Pick<OpenKitNanoHostConfig, 'identityId' | 'deploymentId'>;
}): Promise<NanoHostRuntimeTargetStatusObservation> {
  if (input.mode !== 'server') {
    return {
      ok: false,
      code: 'nanohost_transport_admin_server_mode_required',
      httpStatus: 404,
      message: 'NanoHost transport administration is only available in server mode.',
    };
  }
  const unavailable = (reason?: string): NanoHostRuntimeTargetStatusObservation => ({
    ok: false,
    code: 'nanohost_transport_storage_unavailable',
    httpStatus: 503,
    message:
      reason === 'corrupt'
        ? 'NanoHost transport storage is corrupt and requires recovery.'
        : reason === 'unsupported'
          ? 'NanoHost transport storage schema or journal is unsupported.'
          : reason === 'migration-failed'
            ? 'NanoHost transport storage migration failed.'
            : reason === 'full'
              ? 'NanoHost transport storage is full.'
              : reason === 'missing'
                ? 'NanoHost transport storage is missing.'
                : 'NanoHost transport token storage is unavailable.',
  });
  if (!input.nanoHostConfig) {
    return {
      ok: false,
      code: 'nanohost_transport_config_unavailable',
      httpStatus: 503,
      message: 'NanoHost deployment configuration is unavailable.',
    };
  }
  if (!input.readSnapshot) return unavailable();
  const observed = await input.readSnapshot(input.nanoHostConfig.identityId);
  switch (observed.state) {
    case 'unavailable':
    case 'failed-verification':
      return unavailable(observed.reason);
    case 'proved-absent':
      return {
        ok: false,
        code: 'nanohost_runtime_target_not_found',
        httpStatus: 404,
        message: 'Configured NanoHost RuntimeTarget is unavailable.',
      };
    case 'value': {
      const target = observed.value;
      if (
        !target ||
        target.identityId !== input.nanoHostConfig.identityId ||
        target.deploymentId !== input.nanoHostConfig.deploymentId
      ) {
        return {
          ok: false,
          code: 'nanohost_runtime_target_not_found',
          httpStatus: 404,
          message: 'Configured NanoHost RuntimeTarget is unavailable.',
        };
      }
      return {
        ok: true,
        status: NanoHostRuntimeTargetStatusResponseSchema.parse({
          connectionGeneration: target.connectionGeneration,
          deploymentId: target.deploymentId,
          freshEmpty: target.freshEmpty,
          identityId: target.identityId,
          observedAt: target.observedAt,
          physicalEpoch: target.physicalEpoch,
          predecessorFenced: target.predecessorFenced,
          ready: target.ready,
        }),
      };
    }
    default: {
      const exhaustive: never = observed;
      throw new Error(`Unhandled AsyncReadResult state: ${String(exhaustive)}`);
    }
  }
}
