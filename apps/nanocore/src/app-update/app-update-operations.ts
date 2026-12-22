import { isDeepStrictEqual } from 'node:util';
import type {
  APP_UPDATE_OPERATION_DEFINITIONS,
  AppUpdatePreflightResponse,
} from '@openkit/app-api-schemas';
import { recordServerAuditEvent } from '../audit-events.js';
import { auditAuthenticationFromActor } from '../auth/audit-attribution.js';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import type { StorageCaller } from '../storage/storage-caller.js';
import {
  hasAppUpdateStartHandoffOffMain,
  observeAppUpdatePreflight,
} from './app-update-storage.js';
import type { AppUpdateHostCommand } from './host-request.js';
import type { AppUpdateHostResult, AppUpdateHostTransport } from './host-transport.js';

const HOST_ERROR_STATUS: Readonly<Record<string, number>> = {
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

/** Joins App-update definitions to the receipt-bound host transport and off-Main audit/storage owners. */
export function createAppUpdateOperationImplementations(input: {
  readonly dataRoot: string;
  readonly transport: AppUpdateHostTransport | null;
  readonly observePreflight?:
    | ((options: {
        readonly caller: StorageCaller;
        readonly signal?: AbortSignal | undefined;
      }) => Promise<AppUpdatePreflightResponse>)
    | undefined;
}) {
  const { dataRoot, transport } = input;
  const observePreflight =
    input.observePreflight ??
    (({ caller, signal }) => observeAppUpdatePreflight({ dataRoot, caller, signal }));

  /** Invokes the admitted helper or reports that deployment configuration is absent. */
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

  /** Refuses model-mediated host effects until an exact approval binding adapter is admitted. */
  function requireHuman(context: AdmittedOperationContext): void {
    if (context.delivery === 'model') {
      throw new OperationError(
        'unsupported_operation',
        'Agent-mediated App update requires an exact approval binding and is unsupported.',
        403
      );
    }
  }

  /** Classifies bounded helper refusals without claiming an effect was rolled back. */
  function status(result: AppUpdateHostResult) {
    if (!result.ok) {
      throw new OperationError(result.code, result.message, HOST_ERROR_STATUS[result.code] ?? 503);
    }
    return result.status;
  }

  return {
    'app-update.preflight': (_request, context) =>
      observePreflight({ caller: context.caller, signal: context.signal }),

    'app-update.prepare': async (request, context) => {
      requireHuman(context);
      const result = await invoke({
        expectedCurrentImageId: request.expectedCurrentImageId,
        op: 'prepare',
        source: request.source,
      });
      const receipt = status(result);
      if (
        receipt.stage !== 'prepared' ||
        receipt.outcome !== 'prepared' ||
        receipt.expectedCurrentImageId !== request.expectedCurrentImageId ||
        !isDeepStrictEqual(receipt.source, request.source) ||
        !receipt.approvalSummary ||
        !receipt.helperSha256 ||
        !receipt.preparedHelperSha256
      ) {
        throw new OperationError(
          'app_update_recovery_required',
          'Installed helper returned an incomplete or mismatched prepared receipt.',
          409
        );
      }
      return {
        approvalSummary: receipt.approvalSummary,
        helperSha256: receipt.helperSha256,
        preparedHelperSha256: receipt.preparedHelperSha256,
        expectedCurrentImageId: receipt.expectedCurrentImageId,
        preparedAt: receipt.preparedAt,
        requestId: receipt.requestId,
        source: receipt.source,
        stage: 'prepared' as const,
      };
    },

    'app-update.start': async (request, context) => {
      requireHuman(context);
      const actor = publicOperationActor(context);
      const authentication = context.authentication ?? auditAuthenticationFromActor(actor);
      const actorAttribution = {
        actor: { id: actor.userId, kind: 'user' as const },
        ...(authentication ? { authentication } : {}),
      };

      await recordServerAuditEvent(dataRoot, {
        action: 'app.update.start',
        category: 'system',
        outcome: 'succeeded',
        requestId: request.requestId,
        resource: `app-update:${request.requestId}`,
        severity: 'info',
        summary: 'Authorized App-update start request was accepted.',
        ...actorAttribution,
      });
      await context.recheckAdmission?.();

      const result = await invoke({
        maintenanceConsent: true,
        op: 'start',
        requestId: request.requestId,
      });
      const mismatchedReceipt =
        result.ok && result.status.requestId.toLowerCase() !== request.requestId.toLowerCase();
      const settledResult: AppUpdateHostResult = mismatchedReceipt
        ? {
            ok: false,
            code: 'app_update_recovery_required',
            message: 'App-update host helper returned a receipt for a different request ID.',
          }
        : result;

      await recordServerAuditEvent(dataRoot, {
        action: 'app.update.start.handoff',
        category: 'system',
        ...(settledResult.ok
          ? { outcome: 'succeeded' as const }
          : { errorCode: settledResult.code, outcome: 'failed' as const }),
        requestId: request.requestId,
        resource: `app-update:${request.requestId}`,
        severity: settledResult.ok ? 'info' : 'error',
        summary: settledResult.ok
          ? 'App-update start host handoff returned a receipt.'
          : 'App-update start host handoff did not return a matching receipt.',
        ...actorAttribution,
      });

      return status(settledResult);
    },

    'app-update.status': async (request, context) => {
      requireHuman(context);
      const result = await invoke({ op: 'status', requestId: request.requestId });
      if (!result.ok && result.code === 'app_update_not_found') {
        const hadHandoff = await hasAppUpdateStartHandoffOffMain(
          dataRoot,
          request.requestId,
          context.caller,
          context.signal
        );
        if (hadHandoff) {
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
      const receipt = status(result);
      if (receipt.requestId.toLowerCase() !== request.requestId.toLowerCase()) {
        throw new OperationError(
          'app_update_recovery_required',
          'App-update host helper returned a receipt for a different request ID.',
          409
        );
      }
      return receipt;
    },
  } satisfies FamilyImplementations<typeof APP_UPDATE_OPERATION_DEFINITIONS>;
}
