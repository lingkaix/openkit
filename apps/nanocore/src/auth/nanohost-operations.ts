import type { NANOHOST_OPERATION_DEFINITIONS, OperationInput } from '@openkit/app-api-schemas';
import {
  AbortNanoHostTransportRotationResponseSchema,
  DecommissionNanoHostResponseSchema,
  EnrollNanoHostResponseSchema,
  IssueNanoHostTransportTokenResponseSchema,
  RotateNanoHostTransportTokenResponseSchema,
} from '@openkit/app-api-schemas';
import type { OpenKitNanoHostConfig } from '@openkit/config-schema';
import { allocateEntityId, isEntityId } from '@openkit/protocol';
import type { CoreMode } from '../config/mode.js';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { readConfiguredNanoHostRuntimeTargetStatus } from '../runtime/nanohost-runtime-target.js';
import type { NanoHostCoreReads } from '../storage/control-kernel-port.js';
import type { CoreDb } from '../storage/db.js';
import type { AdmittedNanoHostTransportStorage } from '../storage/nanohost-transport-owner.js';
import type { StorageResult } from '../storage/storage-owner.js';
import {
  DeploymentAdminRequiredError,
  requireCurrentDeploymentAdmin,
} from './access-token-store.js';
import type { Actor } from './identity.js';
import {
  type ControlNanoHostTransportResult,
  NANOHOST_TRANSPORT_ADMIN_REFUSAL,
  nanoHostTransportAdminFacts,
} from './nanohost-transport-codecs.js';
import {
  abortNanoHostTransportRotation,
  fenceNanoHostTransportAuthority,
} from './nanohost-transport-lifecycle.js';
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
  getNanoHostTransportTokenRecord,
  isNanoHostTransportIdentityActive,
  listNanoHostTransportTokenRecords,
  type NanoHostTransportEnrollment,
  type NanoHostTransportTokenRecord,
  nanoHostTransportCommitState,
  type PreparedNanoHostTransportWriter,
  prepareNanoHostTransportWriter,
  recordNanoHostTransportAudit,
  revokeNanoHostTransportTokenRecord,
  rotateNanoHostTransportTokenRecord,
  submitNanoHostTransportDecommission,
  submitNanoHostTransportEnrollment,
  submitNanoHostTransportRevocation,
} from './nanohost-transport-token-store.js';

/**
 * Commits the exact enrollment tuple on the selected Native opening after a
 * decisive Core administrator recheck ordered against issuance. A refusal
 * carries the original Worker commit certainty.
 */
export type NanoHostAdministratorEnroll = (
  input: NanoHostTransportEnrollment & { readonly actor: Actor }
) => Promise<Extract<ControlNanoHostTransportResult, { kind: 'record' }>>;

/** The worker orders staged Native revocation against the current Core administrator.
 * Its acknowledgement is for the exact original Native outcome, with the original Audit stage
 * still to be acknowledged. An unknown Native submission throws with its commit certainty.
 */
export type NanoHostAdministratorRevoke = (input: {
  readonly actor: Actor;
  readonly expected: NanoHostTransportTokenRecord;
}) => Promise<
  StorageResult<
    'nanohost' | 'control-kernel',
    { readonly record: NanoHostTransportTokenRecord; acknowledgeAudit(): Promise<void> }
  >
>;

/** Production credential.revoke handoff for the acknowledged Native owner. */
export async function revokeAdmittedNanoHostInboundCredential(
  input: {
    readonly storage: StorageResult<'nanohost', AdmittedNanoHostTransportStorage>;
    readonly sessionAuthority?: NanoHostTransportSessionAuthority;
    readonly commitRevoke?: NanoHostAdministratorRevoke;
  },
  tokenId: string,
  context: AdmittedOperationContext
): Promise<void> {
  const { storage, commitRevoke, sessionAuthority } = input;
  if (storage.state !== 'ready' || !commitRevoke || !sessionAuthority)
    return failure(
      'NanoHost transport administration is unavailable.',
      'nanohost_transport_storage_unavailable',
      503
    );

  const actor = nanoHostTransportAdminFacts(publicOperationActor(context));
  const selected = storage.value;
  const prior = selected.owner.read((sqlite) =>
    getNanoHostTransportTokenRecord({ sqlite }, tokenId)
  );
  if (prior.state !== 'ready')
    return failure(
      'NanoHost transport administration is unavailable.',
      'nanohost_transport_storage_unavailable',
      503
    );
  if (!prior.value)
    return failure(
      'NanoHost transport token not found.',
      'nanohost_transport_token_not_found',
      404
    );

  const expected = prior.value;
  await context.recheckAdmission?.();
  const fence = () =>
    fenceNanoHostTransportAuthority(
      selected,
      sessionAuthority,
      expected.ownerNanoHostIdentityId,
      new Date().toISOString()
    );
  let outcome: Awaited<ReturnType<NanoHostAdministratorRevoke>>;
  try {
    outcome = await commitRevoke({ actor, expected });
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
    outcome.state !== 'ready' ||
    outcome.value.record.tokenId !== expected.tokenId ||
    outcome.value.record.ownerNanoHostIdentityId !== expected.ownerNanoHostIdentityId ||
    outcome.value.record.deploymentId !== expected.deploymentId ||
    outcome.value.record.predecessorTokenId !== expected.predecessorTokenId ||
    outcome.value.record.status !== 'revoked'
  )
    return failure(
      'NanoHost transport administration requires recovery.',
      'nanohost_transport_storage_unavailable',
      503
    );

  await fence();
  await outcome.value.acknowledgeAudit();
}

/** Revokes through the original writer, physical fencing and awaited lifecycle Audit. */
export async function revokeNanoHostInboundCredential(
  {
    coreDb,
    mode,
    sessionAuthority,
  }: {
    readonly coreDb: CoreDb | undefined;
    readonly mode: CoreMode;
    readonly sessionAuthority?: NanoHostTransportSessionAuthority;
  },
  tokenId: string,
  context: AdmittedOperationContext
): Promise<void> {
  const actor = context.actorRef;
  if (mode !== 'server' || !coreDb)
    throw new OperationError(
      'nanohost_transport_storage_unavailable',
      'NanoHost transport administration is unavailable.',
      mode === 'server' ? 503 : 404
    );

  const admin = { ...publicOperationActor(context) };
  const beforeSubmit = context.recheckAdmission;
  let record: NanoHostTransportTokenRecord | null;
  if (sessionAuthority) {
    const prior = getNanoHostTransportTokenRecord(coreDb!, tokenId);
    const writer = await prepareNanoHostTransportWriter(coreDb!);
    await beforeSubmit?.();
    try {
      record = await submitNanoHostTransportRevocation(writer, tokenId, {}, admin);
    } catch (error) {
      if (nanoHostTransportCommitState(error) === 'unknown' && prior) {
        try {
          await fenceNanoHostTransportAuthority(
            coreDb!,
            sessionAuthority,
            prior.ownerNanoHostIdentityId,
            new Date().toISOString()
          );
        } catch {
          // Process fencing ran first; readiness failure must preserve the original unknown commit.
        }
      }
      throw error;
    }
    if (record)
      await fenceNanoHostTransportAuthority(
        coreDb!,
        sessionAuthority,
        record.ownerNanoHostIdentityId,
        new Date().toISOString()
      );
  } else {
    record = await revokeNanoHostTransportTokenRecord(coreDb!, tokenId, {}, admin, beforeSubmit);
  }
  if (!record) {
    return failure(
      'NanoHost transport token not found.',
      'nanohost_transport_token_not_found',
      404
    );
  }

  await recordNanoHostTransportLifecycleAuditEvent(
    coreDb!,
    'nanohost.transport.revoke',
    record,
    actor.id
  );
}

/**
 * Records a server audit event for one successful NanoHost transport lifecycle operation.
 *
 * @param writer Admitted Core Audit stage for the original lifecycle event.
 * @param action Stable NanoHost transport lifecycle action.
 * @param record Redacted token record affected by the operation.
 * @param actorUserId User id that requested the operation when authenticated.
 */
async function recordNanoHostTransportLifecycleAuditEvent(
  writer: CoreDb | PreparedNanoHostTransportWriter,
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

/** Exact native NanoHost handler signatures; facts remain in the browser-safe family table. */
type NanoHostImplementations = FamilyImplementations<typeof NANOHOST_OPERATION_DEFINITIONS>;

/** Joins enrollment, named-slot delivery, lifecycle fencing and RuntimeTarget observation to their existing owners. */
export function createNanoHostOperationImplementations({
  coreDb,
  mode,
  nanoHostConfig,
  sessionAuthority,
  readNanoHostTarget,
  nanoHostEnrollment,
  afterNanoHostTransportAcknowledgement,
  administratorTransport,
}: {
  readonly coreDb: CoreDb | undefined;
  readonly mode: CoreMode;
  readonly nanoHostConfig?: Pick<OpenKitNanoHostConfig, 'identityId' | 'deploymentId'> &
    Partial<OpenKitNanoHostConfig>;
  readonly sessionAuthority?: NanoHostTransportSessionAuthority;
  readonly readNanoHostTarget?: NanoHostCoreReads['readTarget'];
  /** Waits for the admitted Native owner before running a synchronous administrator read. */
  readonly afterNanoHostTransportAcknowledgement?: <Value>(
    read: () => Value,
    signal?: AbortSignal
  ) => Promise<Value>;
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
  function requireNanoHostEnvironment() {
    requireNanoHostServerMode();
    if (!coreDb || administratorTransport?.storage.state !== 'ready')
      return unavailableNanoHostTransportStorage();
    const storage = administratorTransport.storage.value;
    readTokenStore(storage, () => undefined);
    return { storage, writer: administratorTransport };
  }

  function readTokenStore<Value>(
    storage: AdmittedNanoHostTransportStorage,
    read: (sqlite: CoreDb['sqlite']) => Value
  ): Value {
    const result = storage.owner.read(read);
    if (result.state !== 'ready') return unavailableNanoHostTransportStorage();
    return result.value;
  }

  /** Resolves lifecycle authority from the deployment enrollment. */
  function readRegisteredNanoHostConfig(
    storage: AdmittedNanoHostTransportStorage,
    config: OpenKitNanoHostConfig
  ): OpenKitNanoHostConfig | undefined {
    const registrations = readTokenStore(
      storage,
      (sqlite) =>
        sqlite
          .prepare(
            'SELECT identity_id FROM nanohost_integration_identities WHERE deployment_id = ? LIMIT 2'
          )
          .all(config.deploymentId) as { identity_id: string }[]
    );
    // The current profile accepts one registration. Storage does not select an authority.
    const registration = registrations[0];
    if (!registration) return undefined;
    if (registrations.length > 1 || !isEntityId('host', registration.identity_id))
      return failure('NanoHost registration binding conflicts.', 'nanohost_binding_conflict', 409);
    return { ...config, identityId: registration.identity_id };
  }

  /** Reads configured sinks and resolves enrollment when the Token operation needs it. */
  function requireNanoHostConfig(resolveRegistration = true): OpenKitNanoHostConfig {
    if (!nanoHostConfig?.credentialSlots)
      failure(
        'NanoHost deployment configuration is unavailable.',
        'nanohost_transport_config_unavailable',
        503
      );
    const config = nanoHostConfig as OpenKitNanoHostConfig;
    const storage = administratorTransport?.storage ?? nanoHostEnrollment?.storage;
    if (!resolveRegistration || storage?.state !== 'ready') return config;
    return readRegisteredNanoHostConfig(storage.value, config) ?? config;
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
  function requireCurrentDelivery(
    storage: AdmittedNanoHostTransportStorage,
    record: NanoHostTransportTokenRecord
  ): void {
    const usable = readTokenStore(storage, (sqlite) => {
      const current = getNanoHostTransportTokenRecord({ sqlite }, record.tokenId);
      return (
        current &&
        current.ownerNanoHostIdentityId === record.ownerNanoHostIdentityId &&
        current.deploymentId === record.deploymentId &&
        isNanoHostTransportIdentityActive(
          { sqlite },
          current.ownerNanoHostIdentityId,
          current.deploymentId
        ) &&
        evaluateNanoHostTransportTokenUsability(current).usable
      );
    });
    if (!usable) throw new Error('NanoHost transport credential changed before delivery.');
  }

  /** Clears only this decommission's currently revoked credential after the native wait. */
  function clearDecommissionedSlot(
    storage: AdmittedNanoHostTransportStorage,
    config: OpenKitNanoHostConfig,
    slot: 'A' | 'B'
  ): void {
    const sink = configuredSink(config, slot);
    const tokenId = readNanoHostCredentialSlotTokenId(sink);
    if (tokenId !== null) {
      const record = readTokenStore(storage, (sqlite) =>
        getNanoHostTransportTokenRecord({ sqlite }, tokenId)
      );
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
   * Counts durable tokens for one identity+deployment to derive issuance generation.
   *
   * @param storage Admitted NanoHost database that owns the Tokens.
   * @param ownerNanoHostIdentityId Configured NanoHost identity.
   * @param deploymentId Declared deployment binding.
   * @returns Positive issuance generation for the newest token row.
   */
  function nextIssuanceGeneration(
    storage: AdmittedNanoHostTransportStorage,
    ownerNanoHostIdentityId: string,
    deploymentId: string
  ): number {
    const row = readTokenStore(
      storage,
      (sqlite) =>
        sqlite
          .prepare(
            `SELECT COUNT(*) AS count
         FROM nanohost_transport_tokens
         WHERE owner_nanohost_identity_id = ? AND deployment_id = ?`
          )
          .get(ownerNanoHostIdentityId, deploymentId) as { count: number }
    );
    return Math.max(1, Number(row.count));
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
      requireCurrentDeploymentAdmin(coreDb!, publicOperationActor(context));
      requireCurrentDelivery(storage, issued.record);
      const issuanceGeneration = nextIssuanceGeneration(
        storage,
        options.identityId,
        options.deploymentId
      );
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
      if (!coreDb || !nanoHostEnrollment || nanoHostEnrollment.storage.state !== 'ready')
        return unavailableNanoHostTransportStorage();

      const { storage, commitEnroll } = nanoHostEnrollment;
      const config = requireNanoHostConfig(false);
      const readExistingIdentity = () =>
        storage.value.owner.read((sqlite) => {
          const registrations = sqlite
            .prepare(
              `SELECT identity_id, deployment_id, status FROM nanohost_integration_identities
               WHERE deployment_id = ? OR identity_id = ? LIMIT 2`
            )
            .all(config.deploymentId, config.identityId) as {
            identity_id: string;
            deployment_id: string;
            status: string;
          }[];
          const history = sqlite
            .prepare(
              `SELECT COUNT(*) AS count FROM nanohost_transport_tokens
               WHERE deployment_id = ? OR owner_nanohost_identity_id = ?`
            )
            .get(config.deploymentId, config.identityId) as { count: number };
          return { registrations, retainedHistory: history.count > 0 };
        });
      const existingIdentity = afterNanoHostTransportAcknowledgement
        ? await afterNanoHostTransportAcknowledgement(readExistingIdentity, context.signal)
        : readExistingIdentity();
      if (existingIdentity.state !== 'ready') return unavailableNanoHostTransportStorage();
      const { registrations, retainedHistory } = existingIdentity.value;
      if (registrations.length > 1)
        return failure(
          'NanoHost registration binding conflicts.',
          'nanohost_binding_conflict',
          409
        );
      const registration = registrations[0];
      if (registration?.status === 'active')
        return failure(
          'Configured NanoHost identity is already enrolled.',
          'nanohost_already_enrolled',
          409
        );

      if (
        (!registration && retainedHistory) ||
        (registration &&
          (registration.deployment_id !== config.deploymentId ||
            registration.status !== 'decommissioned' ||
            !isEntityId('host', registration.identity_id)))
      )
        return failure(
          'NanoHost registration binding conflicts.',
          'nanohost_binding_conflict',
          409
        );

      try {
        // Native enrollment arbitrates competing allocations by deployment and atomically
        // commits the winning identity and first authorization. A retry never claims its secret.
        const identityId = registration?.identity_id ?? allocateEntityId('host');
        const actorUserId = context.actorRef.id;
        const requestActor = nanoHostTransportAdminFacts(publicOperationActor(context));
        const tokenId = allocateEntityId('nhtok');
        const secret = createOpenKitAccessTokenSecret();
        const sink = configuredSink(config, input.targetSlot);
        const slotResult = deliverNanoHostTransportTokenToNamedSlot({
          deploymentId: config.deploymentId,
          identityId,
          issuanceGeneration: 1,
          secret,
          sink,
          slot: input.targetSlot,
          tokenId,
          writeDisposition: 'exclusive-create',
        });

        try {
          await context.recheckAdmission?.();
          requireCurrentDeploymentAdmin(coreDb, requestActor);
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
              deploymentId: config.deploymentId,
              expiresAt: input.expiresAt,
              ownerNanoHostIdentityId: identityId,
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
          record.deploymentId !== config.deploymentId ||
          record.ownerNanoHostIdentityId !== identityId ||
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
          deploymentId: config.deploymentId,
          identityId,
          record,
          slotResult,
          targetSlot: input.targetSlot,
        });
      } catch (error) {
        rethrowNanoHostOperationError(error);
        return failure('NanoHost enrollment failed.', 'nanohost_enroll_failed', 400);
      }
    },

    'nanohost.runtime-target': (
      _input?: OperationInput<'nanohost.runtime-target'>,
      context?: AdmittedOperationContext
    ) => {
      const read = () => {
        const observation = readConfiguredNanoHostRuntimeTargetStatus({
          coreDb,
          mode,
          ...(readNanoHostTarget ? { readNanoHostTarget } : {}),
          ...(nanoHostConfig ? { nanoHostConfig } : {}),
        });
        if (!observation.ok)
          return failure(observation.message, observation.code, observation.httpStatus);
        return observation.status;
      };
      return afterNanoHostTransportAcknowledgement &&
        mode === 'server' &&
        nanoHostConfig &&
        readNanoHostTarget
        ? afterNanoHostTransportAcknowledgement(read, context?.signal)
        : read();
    },

    'nanohost.token-issue': async (input, context) => {
      const actor = context.actorRef;
      const { storage, writer } = requireNanoHostEnvironment();

      const config = requireNanoHostConfig();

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
          400
        );
      }
    },

    'nanohost.token-rotate': async (input, context) => {
      const actor = context.actorRef;
      const { storage, writer } = requireNanoHostEnvironment();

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
        const predecessor = readTokenStore(storage, (sqlite) =>
          getNanoHostTransportTokenRecord({ sqlite }, input.tokenId)
        );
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
          requireCurrentDeploymentAdmin(coreDb!, publicOperationActor(context));
          requireCurrentDelivery(storage, rotated.record);
          if (configuredSlotForToken(config, input.tokenId) !== predecessorSlot)
            throw new Error('NanoHost predecessor slot changed before rotation delivery.');
          slotResult = deliverNanoHostTransportTokenToNamedSlot({
            deploymentId: config.deploymentId,
            identityId: config.identityId,
            issuanceGeneration: nextIssuanceGeneration(
              storage,
              config.identityId,
              config.deploymentId
            ),
            secret: rotated.secret,
            sink: configuredSink(config, targetSlot),
            slot: targetSlot,
            tokenId: rotated.tokenId,
            writeDisposition: 'replace',
          });
        } catch (error) {
          if (sessionAuthority) {
            await abortNanoHostTransportRotation(storage, sessionAuthority, {
              administratorTransport: writer,
              auditActorUserId: actor.id,
              predecessorTokenId: rotated.rotatedRecord.tokenId,
              successorSink: configuredSink(config, targetSlot),
              successorTokenId: rotated.tokenId,
            });
          }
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
          400
        );
      }
    },

    'nanohost.token-rotation-abort': async (input, context) => {
      const { storage, writer } = requireNanoHostEnvironment();
      const config = requireNanoHostConfig();
      if (!sessionAuthority) {
        return failure(
          'NanoHost session authority is unavailable.',
          'nanohost_transport_unavailable',
          503
        );
      }
      const successor = readTokenStore(storage, (sqlite) =>
        getNanoHostTransportTokenRecord({ sqlite }, input.tokenId)
      );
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
        sessionAuthority,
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

    'nanohost.decommission': async (_input, context) => {
      const actor = context.actorRef;
      const { storage, writer } = requireNanoHostEnvironment();
      const configured = requireNanoHostConfig(false);
      if (!sessionAuthority) {
        return failure(
          'NanoHost session authority is unavailable.',
          'nanohost_transport_unavailable',
          503
        );
      }
      const config = readRegisteredNanoHostConfig(storage, configured);
      if (!config)
        throw new Error(
          'NanoHost decommission requires the exact active identity and deployment pair.'
        );
      const snapshot = { deploymentId: config.deploymentId, identityId: config.identityId };
      const admin = { ...publicOperationActor(context) };
      const beforeSubmit = context.recheckAdmission;
      await beforeSubmit?.();
      let records: NanoHostTransportTokenRecord[];
      try {
        records = await submitNanoHostTransportDecommission(writer, snapshot, admin);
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
      clearDecommissionedSlot(storage, config, 'A');
      clearDecommissionedSlot(storage, config, 'B');
      const retainedRecords = readTokenStore(storage, (sqlite) =>
        listNanoHostTransportTokenRecords({ sqlite })
      ).filter(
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
        actorUserId: actor.id,
        newlyRevokedCount: records.length,
        retainedTokenCount: retainedRecords.length,
        tokenLineage,
      });
      return DecommissionNanoHostResponseSchema.parse({
        identityId: config.identityId,
        revokedTokenCount: records.length,
        status: 'decommissioned',
      });
    },
  } satisfies NanoHostImplementations;
}

/** Throws the same owned failure without an HTTP response or a transport dependency. */
function failure(message: string, code: string, status: number): never {
  throw new OperationError(code, message, status);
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
