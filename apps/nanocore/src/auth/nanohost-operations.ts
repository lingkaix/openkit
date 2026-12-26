import type { NANOHOST_OPERATION_DEFINITIONS, OperationInput } from '@openkit/app-api-schemas';
import {
  AbortNanoHostTransportRotationResponseSchema,
  DecommissionNanoHostResponseSchema,
  EnrollNanoHostResponseSchema,
  IssueNanoHostTransportTokenResponseSchema,
  RotateNanoHostTransportTokenResponseSchema,
} from '@openkit/app-api-schemas';
import type { OpenKitNanoHostConfig } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import type { CoreMode } from '../config/mode.js';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { readNanoHostRuntimeTargetOffMain } from '../runtime/nanohost-lifecycle.js';
import {
  type NanoHostRuntimeTargetReadResult,
  readConfiguredNanoHostRuntimeTargetStatusAsync,
} from '../runtime/nanohost-runtime-target-status.js';
import { type CoreDb, readDataRootDeploymentId } from '../storage/db.js';
import type { AdmittedNanoHostTransportStorage } from '../storage/nanohost-transport-owner.js';
import type { StorageResult } from '../storage/storage-owner.js';
import { APPROVED_STORAGE_REFUSALS } from '../storage/storage-refusals.js';
import { DeploymentAdminRequiredError } from './access-token-store.js';
import type { Actor } from './identity.js';
import {
  type ControlNanoHostTransportResult,
  NANOHOST_HOST_MISMATCH_REFUSAL,
  NANOHOST_TRANSPORT_ADMIN_REFUSAL,
  nanoHostTransportAdminFacts,
} from './nanohost-transport-codecs.js';
import {
  abortNanoHostTransportRotation,
  fenceNanoHostTransportAuthority,
} from './nanohost-transport-lifecycle.js';
import {
  getNanoHostTransportDeliveryOffMain,
  getNanoHostTransportIdentityOffMain,
  getNanoHostTransportTokenOffMain,
  isNanoHostStorageAvailableOffMain,
  listNanoHostTransportTokensOffMain,
  verifyCurrentDeploymentAdminOffMain,
} from './nanohost-transport-native.js';
import type { NanoHostTransportSessionAuthority } from './nanohost-transport-session.js';
import {
  clearExactOwnedNanoHostCredentialSlot,
  clearNanoHostCredentialSlot,
  deliverNanoHostTransportTokenToNamedSlot,
  readNanoHostCredentialSlotTokenId,
} from './nanohost-transport-sink.js';
import {
  createOpenKitAccessTokenSecret,
  evaluateNanoHostTransportTokenUsability,
} from './nanohost-transport-token.js';
import {
  createNanoHostTransportTokenRecord,
  type NanoHostTransportEnrollment,
  type NanoHostTransportTokenRecord,
  nanoHostTransportCommitState,
  type PreparedNanoHostTransportWriter,
  recordNanoHostTransportAudit,
  revokeNanoHostTransportTokenRecord,
  rotateNanoHostTransportTokenRecord,
  submitNanoHostTransportDecommission,
  submitNanoHostTransportEnrollment,
} from './nanohost-transport-token-store.js';

/**
 * Commits the exact enrollment tuple on the selected Native opening after a
 * decisive Core administrator recheck ordered against issuance. A refusal
 * carries the original Worker commit certainty.
 */
export type NanoHostAdministratorEnroll = (
  input: NanoHostTransportEnrollment & { readonly actor: Actor }
) => Promise<Extract<ControlNanoHostTransportResult, { kind: 'record' }>>;

/**
 * Records a server audit event for one successful NanoHost transport lifecycle operation.
 *
 * @param writer Admitted Core Audit stage for the original lifecycle event.
 * @param action Stable NanoHost transport lifecycle action.
 * @param record Redacted token record affected by the operation.
 * @param actorUserId User id that requested the operation when authenticated.
 */
async function recordNanoHostTransportLifecycleAuditEvent(
  writer: Pick<CoreDb, 'dataRoot'> | PreparedNanoHostTransportWriter,
  action:
    | 'nanohost.transport.enroll'
    | 'nanohost.transport.issue'
    | 'nanohost.transport.revoke'
    | 'nanohost.transport.rotate',
  record: NanoHostTransportTokenRecord,
  actorUserId: string | null
): Promise<void> {
  await recordNanoHostTransportAudit(writer, {
    kind: 'lifecycle-audit',
    action,
    record,
    actorUserId,
  });
}

/**
 * Production credential.revoke handoff for one NanoHost transport Token.
 *
 * The Token is revoked in the deciding Native stage with the admission recheck ordered immediately
 * before submission. Process authority is fenced when the outcome is unknown, and always before the
 * answer: a revoked Token admits no new session, and its live ones close. The lifecycle Audit event
 * is the last write, so a person who reads a success finds every effect of it.
 */
export async function revokeAdmittedNanoHostInboundCredential(
  input: {
    readonly coreDb: Pick<CoreDb, 'dataRoot'> | undefined;
    readonly storage: StorageResult<'nanohost', AdmittedNanoHostTransportStorage>;
    readonly sessionAuthority?: NanoHostTransportSessionAuthority;
  },
  tokenId: string,
  context: AdmittedOperationContext
): Promise<void> {
  const { coreDb, storage, sessionAuthority } = input;
  if (!coreDb || storage.state !== 'ready' || !sessionAuthority)
    return failure(
      'NanoHost transport administration is unavailable.',
      'nanohost_transport_storage_unavailable',
      503
    );

  const selected = storage.value;
  const dataRoot = selected.dataRoot ?? coreDb.dataRoot;
  const actor = nanoHostTransportAdminFacts(publicOperationActor(context));
  let prior: NanoHostTransportTokenRecord | null;
  try {
    prior = await getNanoHostTransportTokenOffMain(dataRoot, tokenId);
  } catch {
    return failure(
      'NanoHost transport administration is unavailable.',
      'nanohost_transport_storage_unavailable',
      503
    );
  }
  if (!prior)
    return failure(
      'NanoHost transport token not found.',
      'nanohost_transport_token_not_found',
      404
    );

  const fence = () =>
    fenceNanoHostTransportAuthority(
      selected,
      sessionAuthority,
      prior.ownerNanoHostIdentityId,
      new Date().toISOString()
    );
  let record: NanoHostTransportTokenRecord | null;
  try {
    record = await revokeNanoHostTransportTokenRecord(
      { dataRoot },
      tokenId,
      {},
      actor,
      context.recheckAdmission
    );
  } catch (error) {
    if (nanoHostTransportCommitState(error) === 'unknown') {
      try {
        await fence();
      } catch {
        // Process fencing ran first. Preserve the original Native acknowledgement uncertainty.
      }
    }
    throw error;
  }
  if (
    !record ||
    record.tokenId !== prior.tokenId ||
    record.ownerNanoHostIdentityId !== prior.ownerNanoHostIdentityId ||
    record.deploymentId !== prior.deploymentId ||
    record.predecessorTokenId !== prior.predecessorTokenId ||
    record.status !== 'revoked'
  )
    return failure(
      'NanoHost transport administration requires recovery.',
      'nanohost_transport_storage_unavailable',
      503
    );

  await fence();
  await recordNanoHostTransportLifecycleAuditEvent(
    { dataRoot },
    'nanohost.transport.revoke',
    record,
    actor.userId
  );
}

/** Exact native NanoHost handler signatures; facts remain in the browser-safe family table. */
type NanoHostImplementations = FamilyImplementations<typeof NANOHOST_OPERATION_DEFINITIONS>;

/** Joins enrollment, named-slot delivery, lifecycle fencing and RuntimeTarget observation to their existing owners. */
export function createNanoHostOperationImplementations({
  coreDb,
  mode,
  nanoHostConfig,
  sessionAuthority,
  readNanoHostTargetAsync,
  nanoHostEnrollment,
  administratorTransport,
}: {
  readonly coreDb: Pick<CoreDb, 'dataRoot'> | undefined;
  readonly mode: CoreMode;
  readonly nanoHostConfig?: Pick<OpenKitNanoHostConfig, 'identityId' | 'deploymentId'> &
    Partial<OpenKitNanoHostConfig>;
  readonly sessionAuthority?: NanoHostTransportSessionAuthority;
  /** Independent off-Main async NanoHost target reader (W6). */
  readonly readNanoHostTargetAsync?: (
    targetId: string,
    signal?: AbortSignal
  ) => Promise<NanoHostRuntimeTargetReadResult>;
  readonly nanoHostEnrollment?: {
    readonly storage: StorageResult<'nanohost', AdmittedNanoHostTransportStorage>;
    readonly commitEnroll: NanoHostAdministratorEnroll;
  };
  readonly administratorTransport?: PreparedNanoHostTransportWriter & {
    readonly storage: StorageResult<'nanohost', AdmittedNanoHostTransportStorage>;
  };
}) {
  /** Preserves the server-mode boundary after primary admission. */
  function requireNanoHostServerMode(): void {
    if (mode !== 'server')
      failure(
        'NanoHost transport administration is only available in server mode.',
        'nanohost_transport_admin_server_mode_required',
        404
      );
  }

  /** Requires the admitted Native reader and deciding writer before any Token mutation. */
  async function requireNanoHostEnvironment() {
    requireNanoHostServerMode();
    if (!coreDb || administratorTransport?.storage.state !== 'ready')
      return unavailableNanoHostTransportStorage();
    const storage = administratorTransport.storage.value;
    const dataRoot = storage.dataRoot ?? coreDb.dataRoot;
    if (!(await isNanoHostStorageAvailableOffMain(dataRoot)))
      return unavailableNanoHostTransportStorage();
    // Only the submit method belongs in the frozen rotation input. Storage holds live owner handles.
    const writer = { submit: administratorTransport.submit.bind(administratorTransport) };
    return { storage, writer, dataRoot };
  }

  async function requireDeploymentAdminOffMain(actor: Actor): Promise<void> {
    if (!coreDb) return unavailableNanoHostTransportStorage();
    const verified = await verifyCurrentDeploymentAdminOffMain(coreDb.dataRoot, actor);
    if (!verified.isDeploymentAdministrator) {
      const refusal = NANOHOST_TRANSPORT_ADMIN_REFUSAL;
      throw new OperationError(refusal.code, refusal.message, refusal.status);
    }
  }

  async function readToken(storage: AdmittedNanoHostTransportStorage, tokenId: string) {
    const dataRoot = storage.dataRoot ?? coreDb?.dataRoot;
    if (!dataRoot) return unavailableNanoHostTransportStorage();
    try {
      return await getNanoHostTransportTokenOffMain(dataRoot, tokenId);
    } catch {
      return unavailableNanoHostTransportStorage();
    }
  }

  /** Returns the configured NanoHost deployment or a fail-closed response. */
  function requireNanoHostConfig(): OpenKitNanoHostConfig & { deploymentId: string } {
    if (!nanoHostConfig?.credentialSlots || !nanoHostConfig.deploymentId)
      failure(
        'NanoHost deployment configuration is unavailable.',
        'nanohost_transport_config_unavailable',
        503
      );
    return nanoHostConfig as OpenKitNanoHostConfig & { deploymentId: string };
  }

  /** Refuses before any Host storage read or write when the request names another Host. */
  function requireConfiguredHostMatch(
    config: Pick<OpenKitNanoHostConfig, 'identityId'>,
    hostId: string
  ): void {
    if (hostId !== config.identityId) {
      const refusal = NANOHOST_HOST_MISMATCH_REFUSAL;
      throw new OperationError(refusal.code, refusal.message, refusal.status);
    }
  }

  /** Returns the configured sink for one named slot. */
  function configuredSink(config: OpenKitNanoHostConfig, slot: 'A' | 'B') {
    return config.credentialSlots[slot];
  }

  /** Returns the slot whose companion metadata names one Token id. */
  function configuredSlotForToken(
    config: OpenKitNanoHostConfig,
    tokenId: string
  ): 'A' | 'B' | null {
    for (const slot of ['A', 'B'] as const) {
      if (readNanoHostCredentialSlotTokenId(configuredSink(config, slot)) === tokenId) {
        return slot;
      }
    }
    return null;
  }

  /** Rechecks current credential facts immediately before a later Main sink effect. */
  async function currentDeliveryGeneration(
    storage: AdmittedNanoHostTransportStorage,
    record: NanoHostTransportTokenRecord
  ): Promise<number> {
    const dataRoot = storage.dataRoot ?? coreDb?.dataRoot;
    if (!dataRoot) return unavailableNanoHostTransportStorage();
    let current: Awaited<ReturnType<typeof getNanoHostTransportDeliveryOffMain>>;
    try {
      current = await getNanoHostTransportDeliveryOffMain(dataRoot, record.tokenId);
    } catch {
      return unavailableNanoHostTransportStorage();
    }
    if (
      !current ||
      current.token.ownerNanoHostIdentityId !== record.ownerNanoHostIdentityId ||
      current.token.deploymentId !== record.deploymentId ||
      !evaluateNanoHostTransportTokenUsability(current.token).usable
    )
      throw new Error('NanoHost transport credential changed before delivery.');
    return current.issuanceGeneration;
  }

  /** Clears only this decommission's currently revoked credential after the native wait. */
  async function clearDecommissionedSlot(
    storage: AdmittedNanoHostTransportStorage,
    config: OpenKitNanoHostConfig,
    slot: 'A' | 'B'
  ): Promise<void> {
    const sink = configuredSink(config, slot);
    const tokenId = readNanoHostCredentialSlotTokenId(sink);
    if (tokenId !== null) {
      const record = await readToken(storage, tokenId);
      if (readNanoHostCredentialSlotTokenId(sink) !== tokenId)
        throw new Error('NanoHost credential slot changed before decommission cleanup.');
      if (
        !record ||
        record.ownerNanoHostIdentityId !== config.identityId ||
        record.deploymentId !== config.deploymentId ||
        record.status !== 'revoked'
      )
        throw new Error('NanoHost credential slot changed before decommission cleanup.');
    }
    clearNanoHostCredentialSlot(sink);
  }

  /**
   * Delivers a newly issued secret to the named sink or revokes the token.
   *
   * @param storage Admitted NanoHost database that owns the Token.
   * @param issued Newly created token id and secret.
   * @param options Slot, sink, and companion identity fields.
   * @returns Redacted slot-result metadata when the write is proved.
   */
  async function deliverOrRevokeIssuedToken(
    storage: AdmittedNanoHostTransportStorage,
    issued: { record: NanoHostTransportTokenRecord; secret: string; tokenId: string },
    options: {
      readonly deploymentId: string;
      readonly identityId: string;
      readonly sink: { companionPath: string; secretPath: string };
      readonly slot: 'A' | 'B';
    },
    context: AdmittedOperationContext
  ): Promise<ReturnType<typeof deliverNanoHostTransportTokenToNamedSlot>> {
    try {
      await context.recheckAdmission?.();
      await requireDeploymentAdminOffMain(publicOperationActor(context));
      const issuanceGeneration = await currentDeliveryGeneration(storage, issued.record);
      await requireDeploymentAdminOffMain(publicOperationActor(context));
      return deliverNanoHostTransportTokenToNamedSlot({
        deploymentId: options.deploymentId,
        identityId: options.identityId,
        issuanceGeneration,
        secret: issued.secret,
        sink: options.sink,
        slot: options.slot,
        tokenId: issued.tokenId,
        writeDisposition: 'replace',
      });
    } catch (error) {
      // This remains the original separate compensator, without a fresh administrator requirement.
      await revokeNanoHostTransportTokenRecord(storage, issued.tokenId);
      throw error;
    }
  }

  return {
    'nanohost.enroll': async (input, context) => {
      requireNanoHostServerMode();
      const config = requireNanoHostConfig();
      requireConfiguredHostMatch(config, input.hostId);
      if (!coreDb || !nanoHostEnrollment || nanoHostEnrollment.storage.state !== 'ready')
        return unavailableNanoHostTransportStorage();

      const { storage, commitEnroll } = nanoHostEnrollment;
      const deploymentId = readDataRootDeploymentId(coreDb.dataRoot);
      if (config.deploymentId !== deploymentId)
        return failure(
          'NanoHost deployment ID must match deploymentId in DATA_ROOT/server/layout.json.',
          'nanohost_deployment_id_mismatch',
          409
        );
      context.signal?.throwIfAborted();
      const dataRoot = storage.value.dataRoot ?? coreDb.dataRoot;
      let existingIdentity: Awaited<ReturnType<typeof getNanoHostTransportIdentityOffMain>>;
      try {
        existingIdentity = await getNanoHostTransportIdentityOffMain(
          dataRoot,
          config.identityId,
          deploymentId,
          { ...(context.signal ? { signal: context.signal } : {}) }
        );
      } catch {
        return unavailableNanoHostTransportStorage();
      }
      context.signal?.throwIfAborted();
      const target = await readNanoHostRuntimeTargetOffMain(dataRoot, config.identityId);
      if (target?.fenced) {
        const { message, status } = APPROVED_STORAGE_REFUSALS.nanohost_fenced;
        return failure(message, 'nanohost_fenced', status);
      }
      if (existingIdentity?.status === 'active')
        return failure(
          'Configured NanoHost identity is already enrolled.',
          'nanohost_already_enrolled',
          409
        );

      try {
        const requestActor = nanoHostTransportAdminFacts(publicOperationActor(context));
        const actorUserId = requestActor.userId;
        const tokenId = allocateEntityId('nhtok');
        const secret = createOpenKitAccessTokenSecret();
        const sink = configuredSink(config, input.targetSlot);
        const slotResult = deliverNanoHostTransportTokenToNamedSlot({
          deploymentId,
          identityId: config.identityId,
          issuanceGeneration: 1,
          secret,
          sink,
          slot: input.targetSlot,
          tokenId,
          writeDisposition: 'exclusive-create',
        });

        try {
          await context.recheckAdmission?.();
          await requireDeploymentAdminOffMain(requestActor);
          if (readNanoHostCredentialSlotTokenId(sink) !== tokenId)
            throw new Error('NanoHost enrollment slot changed before persistence.');
        } catch (error) {
          clearExactOwnedNanoHostCredentialSlot(sink, tokenId);
          throw error;
        }

        let issued: Awaited<ReturnType<typeof submitNanoHostTransportEnrollment>>;
        try {
          issued = await submitNanoHostTransportEnrollment(
            { submit: (command) => commitEnroll({ ...command, actor: requestActor }) },
            {
              deploymentId,
              expiresAt: input.expiresAt,
              ownerNanoHostIdentityId: config.identityId,
              responsibleServerAdminActorId: actorUserId,
              secret,
              tokenId,
            }
          );
        } catch (error) {
          // Only this credential stage's definite rollback proves that delivery is residue.
          if (nanoHostTransportCommitState(error) === 'not-committed')
            clearExactOwnedNanoHostCredentialSlot(sink, tokenId);
          throw error;
        }
        const { record } = issued;
        if (
          record.tokenId !== tokenId ||
          record.deploymentId !== deploymentId ||
          record.ownerNanoHostIdentityId !== config.identityId ||
          record.responsibleServerAdminActorId !== actorUserId ||
          record.expiresAt !== input.expiresAt ||
          record.predecessorTokenId !== null ||
          record.status !== 'active'
        )
          return unavailableNanoHostTransportStorage();

        await recordNanoHostTransportLifecycleAuditEvent(
          coreDb,
          'nanohost.transport.enroll',
          record,
          actorUserId
        );

        return EnrollNanoHostResponseSchema.parse({
          credentialRef: config.credentialRef,
          deploymentId,
          identityId: config.identityId,
          record,
          slotResult,
          targetSlot: input.targetSlot,
        });
      } catch (error) {
        rethrowNanoHostOperationError(error);
        return failure('NanoHost enrollment failed.', 'nanohost_enroll_failed', 400, error);
      }
    },

    'nanohost.runtime-target': (
      _input?: OperationInput<'nanohost.runtime-target'>,
      context?: AdmittedOperationContext
    ) => {
      context?.signal?.throwIfAborted();
      const readSnapshot =
        readNanoHostTargetAsync !== undefined
          ? (targetId: string) => readNanoHostTargetAsync(targetId, context?.signal)
          : coreDb
            ? async (targetId: string): Promise<NanoHostRuntimeTargetReadResult> => {
                try {
                  const target = await readNanoHostRuntimeTargetOffMain(coreDb.dataRoot, targetId, {
                    ...(context?.signal ? { signal: context.signal } : {}),
                  });
                  return target === null
                    ? { state: 'proved-absent' }
                    : { state: 'value', value: target };
                } catch (error) {
                  return {
                    state: 'unavailable',
                    reason: error instanceof Error ? error.message : 'NanoHost target read failed.',
                  };
                }
              }
            : undefined;
      return readConfiguredNanoHostRuntimeTargetStatusAsync({
        mode,
        ...(nanoHostConfig ? { nanoHostConfig } : {}),
        ...(readSnapshot ? { readSnapshot } : {}),
      }).then((observation) =>
        observation.ok
          ? observation.status
          : failure(observation.message, observation.code, observation.httpStatus)
      );
    },

    'nanohost.token-issue': async (input, context) => {
      requireNanoHostServerMode();
      const config = requireNanoHostConfig();
      requireConfiguredHostMatch(config, input.hostId);
      const actor = context.actorRef;
      const { storage, writer } = await requireNanoHostEnvironment();

      try {
        const actorUserId = actor.id;
        const issued = await createNanoHostTransportTokenRecord(
          writer,
          {
            deploymentId: config.deploymentId,
            expiresAt: input.expiresAt,
            ownerNanoHostIdentityId: config.identityId,
            responsibleServerAdminActorId: actorUserId,
          },
          publicOperationActor(context),
          context.recheckAdmission
        );
        const slotResult = await deliverOrRevokeIssuedToken(
          storage,
          issued,
          {
            deploymentId: config.deploymentId,
            identityId: config.identityId,
            sink: configuredSink(config, input.targetSlot),
            slot: input.targetSlot,
          },
          context
        );
        await recordNanoHostTransportLifecycleAuditEvent(
          writer,
          'nanohost.transport.issue',
          issued.record,
          actorUserId
        );

        return IssueNanoHostTransportTokenResponseSchema.parse({
          credentialRef: config.credentialRef,
          record: issued.record,
          slotResult,
          targetSlot: input.targetSlot,
        });
      } catch (error) {
        rethrowNanoHostOperationError(error);
        return failure(
          'NanoHost transport token issuance failed.',
          'nanohost_transport_issue_failed',
          400,
          error
        );
      }
    },

    'nanohost.token-rotate': async (input, context) => {
      const actor = context.actorRef;
      const { storage, writer } = await requireNanoHostEnvironment();

      const config = requireNanoHostConfig();

      try {
        const predecessorSlot = configuredSlotForToken(config, input.tokenId);
        if (!predecessorSlot) {
          return failure(
            'NanoHost transport predecessor slot could not be proved.',
            'nanohost_transport_predecessor_slot_unproved',
            409
          );
        }
        const predecessor = await readToken(storage, input.tokenId);
        if (
          !predecessor ||
          predecessor.ownerNanoHostIdentityId !== config.identityId ||
          predecessor.deploymentId !== config.deploymentId
        )
          return failure(
            'NanoHost transport token not found or not rotatable.',
            'nanohost_transport_token_not_found',
            404
          );
        const targetSlot = predecessorSlot === 'A' ? 'B' : 'A';
        const rotated = await rotateNanoHostTransportTokenRecord(
          writer,
          input.tokenId,
          {
            overlapSeconds: input.overlapSeconds,
          },
          publicOperationActor(context),
          context.recheckAdmission
        );
        if (!rotated) {
          return failure(
            'NanoHost transport token not found or not rotatable.',
            'nanohost_transport_token_not_found',
            404
          );
        }

        let slotResult: ReturnType<typeof deliverNanoHostTransportTokenToNamedSlot>;
        try {
          await context.recheckAdmission?.();
          await requireDeploymentAdminOffMain(publicOperationActor(context));
          const issuanceGeneration = await currentDeliveryGeneration(storage, rotated.record);
          await requireDeploymentAdminOffMain(publicOperationActor(context));
          if (configuredSlotForToken(config, input.tokenId) !== predecessorSlot)
            throw new Error('NanoHost predecessor slot changed before rotation delivery.');
          slotResult = deliverNanoHostTransportTokenToNamedSlot({
            deploymentId: config.deploymentId,
            identityId: config.identityId,
            issuanceGeneration,
            secret: rotated.secret,
            sink: configuredSink(config, targetSlot),
            slot: targetSlot,
            tokenId: rotated.tokenId,
            writeDisposition: 'replace',
          });
        } catch (error) {
          await abortNanoHostTransportRotation(storage, {
            administratorTransport: writer,
            auditActorUserId: actor.id,
            predecessorTokenId: rotated.rotatedRecord.tokenId,
            successorSink: configuredSink(config, targetSlot),
            successorTokenId: rotated.tokenId,
          });
          throw error;
        }

        await recordNanoHostTransportLifecycleAuditEvent(
          writer,
          'nanohost.transport.rotate',
          rotated.record,
          actor.id
        );

        return RotateNanoHostTransportTokenResponseSchema.parse({
          credentialRef: config.credentialRef,
          record: rotated.record,
          rotatedRecord: rotated.rotatedRecord,
          slotResult,
          targetSlot,
        });
      } catch (error) {
        rethrowNanoHostOperationError(error);
        return failure(
          'NanoHost transport token rotation failed.',
          'nanohost_transport_rotate_failed',
          400,
          error
        );
      }
    },

    'nanohost.token-rotation-abort': async (input, context) => {
      const { storage, writer } = await requireNanoHostEnvironment();
      const config = requireNanoHostConfig();
      const successor = await readToken(storage, input.tokenId);
      if (
        !successor?.predecessorTokenId ||
        successor.ownerNanoHostIdentityId !== config.identityId ||
        successor.deploymentId !== config.deploymentId
      ) {
        return failure(
          'NanoHost rotation not found.',
          'nanohost_transport_rotation_not_found',
          404
        );
      }
      const successorSlot = configuredSlotForToken(config, successor.tokenId);
      if (!successorSlot) {
        return failure(
          'NanoHost successor slot could not be proved.',
          'nanohost_transport_successor_slot_unproved',
          409
        );
      }
      const aborted = await abortNanoHostTransportRotation(
        storage,
        {
          administratorTransport: writer,
          auditActorUserId: context.actorRef.id,
          predecessorTokenId: successor.predecessorTokenId,
          successorSink: configuredSink(config, successorSlot),
          successorTokenId: successor.tokenId,
        },
        publicOperationActor(context),
        context.recheckAdmission
      );
      return AbortNanoHostTransportRotationResponseSchema.parse(aborted);
    },

    'nanohost.decommission': async (input, context) => {
      requireNanoHostServerMode();
      const config = requireNanoHostConfig();
      requireConfiguredHostMatch(config, input.hostId);
      const actor = context.actorRef;
      const { storage, writer } = await requireNanoHostEnvironment();
      if (!sessionAuthority) {
        return failure(
          'NanoHost session authority is unavailable.',
          'nanohost_transport_unavailable',
          503
        );
      }
      const snapshot = { deploymentId: config.deploymentId, identityId: config.identityId };
      const admin = { ...publicOperationActor(context) };
      const beforeSubmit = context.recheckAdmission;
      await beforeSubmit?.();
      let decommissioned: Awaited<ReturnType<typeof submitNanoHostTransportDecommission>>;
      try {
        decommissioned = await submitNanoHostTransportDecommission(writer, snapshot, admin);
      } catch (error) {
        if (nanoHostTransportCommitState(error) === 'unknown') {
          try {
            await fenceNanoHostTransportAuthority(
              storage,
              sessionAuthority,
              snapshot.identityId,
              new Date().toISOString()
            );
          } catch {
            // Keep the uncertain native outcome after process authority has been fenced.
          }
        }
        throw error;
      }
      await fenceNanoHostTransportAuthority(
        storage,
        sessionAuthority,
        snapshot.identityId,
        new Date().toISOString()
      );
      await clearDecommissionedSlot(storage, config, 'A');
      await clearDecommissionedSlot(storage, config, 'B');
      const dataRoot = storage.dataRoot ?? coreDb?.dataRoot;
      if (!dataRoot) return unavailableNanoHostTransportStorage();
      let allTokens: NanoHostTransportTokenRecord[];
      try {
        allTokens = await listNanoHostTransportTokensOffMain(dataRoot);
      } catch {
        return unavailableNanoHostTransportStorage();
      }
      const retainedRecords = allTokens.filter(
        (record) =>
          record.ownerNanoHostIdentityId === config.identityId &&
          record.deploymentId === config.deploymentId
      );
      const tokenLineage = retainedRecords
        .map((record) => `${record.tokenId}<-${record.predecessorTokenId ?? 'root'}`)
        .join(',');
      await recordNanoHostTransportAudit(writer, {
        kind: 'decommission-audit',
        identityId: config.identityId,
        deploymentId: config.deploymentId,
        decommissionedAt: decommissioned.decommissionedAt,
        actorUserId: actor.id,
        newlyRevokedCount: decommissioned.records.length,
        retainedTokenCount: retainedRecords.length,
        tokenLineage,
      });
      return DecommissionNanoHostResponseSchema.parse({
        identityId: config.identityId,
        revokedTokenCount: decommissioned.records.length,
        status: 'decommissioned',
      });
    },
  } satisfies NanoHostImplementations;
}

/** Throws the same owned failure without an HTTP response or a transport dependency. */
function failure(message: string, code: string, status: number, cause?: unknown): never {
  throw new OperationError(code, message, status, cause === undefined ? {} : { cause });
}

function unavailableNanoHostTransportStorage(): never {
  return failure(
    'NanoHost transport token storage is unavailable.',
    'nanohost_transport_storage_unavailable',
    503
  );
}

/** Preserves the existing public administrator refusal after new waits and the original operation failures. */
function rethrowNanoHostOperationError(error: unknown): void {
  if (error instanceof DeploymentAdminRequiredError) {
    const refusal = NANOHOST_TRANSPORT_ADMIN_REFUSAL;
    throw new OperationError(refusal.code, refusal.message, refusal.status, { cause: error });
  }
  if (error instanceof OperationError) throw error;
}
