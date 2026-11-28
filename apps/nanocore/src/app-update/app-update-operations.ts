import type { APP_UPDATE_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';

import { hasAppUpdateStartHandoff, prepareServerAuditEvent } from '../audit-events.js';
import type { OperationInvocationDependencies } from '../operation-composition.js';
import { type FamilyImplementations, publicOperationActor } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import type { AppUpdateHostCommand } from './host-request.js';
import type { AppUpdateHostResult, AppUpdateHostTransport } from './host-transport.js';
import { observeAppUpdatePreflight } from './preflight.js';

const HOST_ERROR_STATUS: Record<string, number> = {
  app_update_busy: 409,
  app_update_work_active: 409,
  app_update_preflight_unsupported: 409,
  app_update_capacity: 409,
  app_update_expired: 409,
  app_update_invalid_request: 400,
  app_update_not_found: 404,
  app_update_recovery_required: 409,
  app_update_unconfigured: 503,
  app_update_unavailable: 503,
};

/** Joins App-update definitions to the boot-bound restricted host transport and existing audit owner. */
export function createAppUpdateOperationImplementations(input: {
  readonly coreDb?: CoreDb;
  readonly transport: AppUpdateHostTransport | null;
  readonly observation?: Pick<
    OperationInvocationDependencies,
    'coreDb' | 'store' | 'inflightCommands'
  >;
}) {
  const { coreDb, transport } = input;
  /**
   * Invokes the boot-bound helper or reports that the capability is absent.
   *
   * @param command Closed helper command.
   * @returns Host observation.
   */
  async function invoke(command: AppUpdateHostCommand): Promise<AppUpdateHostResult> {
    if (!transport) {
      return {
        ok: false,
        code: 'app_update_unconfigured',
        message: 'App update is disabled because deployment configuration is absent.',
      };
    }
    return transport.invoke(command);
  }

  /** Refuses model-mediated host effects until the existing exact approval binding has an admitted adapter. */
  function requireHuman(context: import('../operation-contract.js').AdmittedOperationContext) {
    if (context.delivery === 'model')
      throw new OperationError(
        'unsupported_operation',
        'Agent-mediated App update requires an exact approval binding and is unsupported.',
        403
      );
  }

  /** Classifies the host's bounded refusals without claiming an effect was rolled back. */
  function status(result: AppUpdateHostResult) {
    if (!result.ok)
      throw new OperationError(result.code, result.message, HOST_ERROR_STATUS[result.code] ?? 503);
    return result.status;
  }

  return {
    'app-update.preflight': () =>
      observeAppUpdatePreflight(input.observation ?? { coreDb: undefined }),
    'app-update.prepare': async (input, context) => {
      requireHuman(context);
      const result = await invoke({
        expectedCurrentImageId: input.expectedCurrentImageId,
        op: 'prepare',
        source: input.source,
      });
      const receipt = status(result);
      if (!receipt.approvalSummary || !receipt.helperSha256 || !receipt.preparedHelperSha256)
        throw new OperationError(
          'app_update_recovery_required',
          'Installed helper does not supply the complete prepared approval summary.',
          409
        );
      return {
        approvalSummary: receipt.approvalSummary,
        helperSha256: receipt.helperSha256,
        preparedHelperSha256: receipt.preparedHelperSha256,
        expectedCurrentImageId: receipt.expectedCurrentImageId,
        preparedAt: receipt.preparedAt,
        requestId: receipt.requestId,
        source: receipt.source,
        stage: 'prepared',
      };
    },
    'app-update.start': async (input, context) => {
      requireHuman(context);
      const actor = publicOperationActor(context);
      const auditActor = actor ? { actor: { id: actor.userId, kind: 'user' as const } } : {};
      if (coreDb) {
        await getControlStoreWorkerClient().standaloneAudit(coreDb, {
          stage: 'app.update.start',
          event: prepareServerAuditEvent({
            action: 'app.update.start',
            category: 'system',
            coreDb,
            outcome: 'succeeded',
            requestId: input.requestId,
            resource: `app-update:${input.requestId}`,
            severity: 'info',
            summary: 'Authorized App-update start request was accepted.',
            ...auditActor,
          }),
        });
        await context.recheckAdmission?.();
      }

      const result = await invoke({
        maintenanceConsent: true,
        op: 'start',
        requestId: input.requestId,
      });
      if (coreDb) {
        await getControlStoreWorkerClient().standaloneAudit(coreDb, {
          stage: 'app.update.start.handoff',
          event: prepareServerAuditEvent({
            action: 'app.update.start.handoff',
            category: 'system',
            coreDb,
            ...(result.ok
              ? { outcome: 'succeeded' as const }
              : { errorCode: result.code, outcome: 'failed' as const }),
            requestId: input.requestId,
            resource: `app-update:${input.requestId}`,
            severity: result.ok ? 'info' : 'error',
            summary: result.ok
              ? 'App-update start host handoff returned a receipt.'
              : 'App-update start host handoff did not return a receipt.',
            ...auditActor,
          }),
        });
      }

      return status(result);
    },
    'app-update.status': async (input, context) => {
      requireHuman(context);
      const result = await invoke({ op: 'status', requestId: input.requestId });
      if (!result.ok && result.code === 'app_update_not_found') {
        if (coreDb && hasAppUpdateStartHandoff(coreDb, input.requestId)) {
          throw new OperationError(
            'app_update_recovery_required',
            'Receipt removed or commit-only: recovery needed.',
            409
          );
        }
        throw new OperationError(
          'app_update_not_found',
          'No receipt was ever created for this request ID here.',
          404
        );
      }
      return status(result);
    },
  } satisfies FamilyImplementations<typeof APP_UPDATE_OPERATION_DEFINITIONS>;
}
