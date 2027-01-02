import { randomBytes, randomUUID } from 'node:crypto';
import type {
  ACCESS_TOKEN_OPERATION_DEFINITIONS,
  INBOUND_CREDENTIAL_OPERATION_DEFINITIONS,
  InboundCredentialRecord,
  OpenKitAccessTokenRecord as PublicOpenKitAccessTokenRecord,
} from '@openkit/app-api-schemas';
import {
  type ActorRef,
  allocateEntityId,
  isSealedTurnTerminal,
  responsibleUserIdForActor,
  type TurnStatus,
} from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { CoreMode } from '../config/mode.js';
import type { NanoHostTransportSessionAuthority } from '../hosts/nanohost-transport-session.js';
import type { NanoHostTransportTokenRecord } from '../hosts/nanohost-transport-token-store.js';
import {
  type AdmittedOperationContext,
  type FamilyImplementations,
  publicOperationActor,
} from '../operation-contract.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { readAdmittedServerPolicy } from '../policy/admitted-document.js';
import { isCurrentDeploymentAdministrator } from '../policy/operation-authorizer.js';
import { findSchedulerAdmissionForTurnOffMain } from '../runtime/scheduler-storage-ops.js';
import type { WorkerControlGateway } from '../runtime/worker-control-gateway.js';
import type { CoreDb } from '../storage/db.js';
import {
  AccessTokenScopeError,
  createOpenKitAccessTokenSecret,
  hashOpenKitAccessTokenSecret,
  normalizeOpenKitAccessTokenScope,
} from './access-token.js';
import type { ControlAccessTokenLifecycleResult } from './access-token-lifecycle-codecs.js';
import type { OpenKitAccessTokenRecord } from './access-token-store.js';
import { commitBetterAuthStage, registrationDigest } from './better-auth-adapter.js';
import { consumeServerBootstrapToken } from './bootstrap-token.js';
import {
  applyAccessTokenLifecycleOffMain,
  getOpenKitAccessTokenRecordOffMain,
  isCanonicalUserActiveOffMain,
  listOwnedServerAdminTokensOffMain,
  readCredentialSnapshotOffMain,
  sessionExistsOffMain,
  setDefaultServerAdminTokenOffMain,
} from './identity-storage.js';
import { presentControlFacts } from './identity-tx.js';

/** Maps storage check tokens from token lifecycle mutations to their concrete next-step messages. */
function rethrowTokenLifecycleRefusal(error: unknown): never {
  if (error instanceof OperationError) {
    switch (error.storageCheck) {
      case 'delegation-owner-signin':
        throw new OperationError(
          'core.auth.scope_forbidden',
          'Sign in to OpenKit as the server owner to change this.',
          403,
          { cause: error }
        );
      case 'token-rotate-channel':
        throw new OperationError(
          'access_token_not_rotatable',
          'A Channel Token cannot be rotated here. Use its Channel page.',
          409,
          { cause: error }
        );
      case 'token-rotate-already-rotated':
        throw new OperationError(
          'access_token_not_rotatable',
          'This Token was already rotated. Use the new Token.',
          409,
          { cause: error }
        );
      case 'token-rotate-ended':
        throw new OperationError(
          'access_token_not_rotatable',
          'This Token has ended. Create a new one.',
          409,
          { cause: error }
        );
    }
  }
  throw error;
}

/** Preserves the existing public refusal codes after native current-fact revalidation. */
function requireTokenLifecycleResult(
  result: ControlAccessTokenLifecycleResult
): Exclude<ControlAccessTokenLifecycleResult, { kind: 'denied' }> {
  if (result.kind !== 'denied') return result;
  const refusal = {
    deployment_admin_required: {
      message: 'Current deployment administrator authority is required.',
      status: 403,
    },
    workspace_access_denied: { message: 'Workspace access denied.', status: 403 },
    access_token_owner_invalid: {
      message: 'Access token owner must be an exact active canonical user.',
      status: 400,
    },
    'core.auth.scope_forbidden': {
      message: 'Access token scope does not allow this request.',
      status: 403,
    },
  } as const;
  const denied = refusal[result.code];
  throw new OperationError(result.code, denied.message, denied.status);
}

/** Keep the private issuance link off the public record. */
function publicTokenRecord(record: OpenKitAccessTokenRecord): PublicOpenKitAccessTokenRecord {
  return {
    tokenId: record.tokenId,
    ownerUserId: record.ownerUserId,
    scope: record.scope,
    workspaceIds: record.workspaceIds,
    status: record.status,
    issuedAt: record.issuedAt,
    expiresAt: record.expiresAt,
    revokedAt: record.revokedAt,
    predecessorTokenId: record.predecessorTokenId,
    rotatedGraceExpiresAt: record.rotatedGraceExpiresAt,
    lastUsedAt: record.lastUsedAt,
    lastUsedEntry: record.lastUsedEntry,
    lastUsedSource: record.lastUsedSource,
  };
}

async function publicOwnedAdminTokens(coreDb: Pick<CoreDb, 'dataRoot'>, userId: string) {
  const listed = await listOwnedServerAdminTokensOffMain(coreDb.dataRoot, userId);
  return { defaultTokenId: listed.defaultTokenId, items: listed.items.map(publicTokenRecord) };
}

/** Minimal turn lookup/interrupt seam for worker-run credential observation & revocation. */
export interface WorkerRunTurnPort {
  getTurnById?(run: {
    readonly workspaceId: string;
    readonly turnId: string;
  }): Promise<{ readonly status: TurnStatus } | null>;
}

/** How long the list waits for an extension before it shows every other credential without its keys. */
const EXTENSION_KEYS_LIMIT_MS = 5_000;

/** The owner of keys that let external programs reach OpenKit through an extension. */
export interface ExtensionKeys {
  /**
   * Reads the keys, and gives the function that decides which of them this person can manage at the
   * moment of its call. A caller that sees a key cannot always end it: `credential.revoke` has its
   * own rule of entry.
   */
  read(
    context: AdmittedOperationContext
  ): Promise<() => Promise<{ id: string; name: string; lastUsedAt: string | null }[]>>;
  /**
   * Ends exactly this key, its session and a waiting request. A key that has ended already stays so,
   * and a later key of the same connection goes on.
   */
  end(id: string, context: AdmittedOperationContext): Promise<void>;
}

/** Existing owners supplied by App assembly. */
export interface InboundCredentialOwners {
  readonly coreDb: Pick<CoreDb, 'dataRoot'> | undefined;
  readonly mode: CoreMode;
  readonly store?: WorkerRunTurnPort | undefined;
  readonly workerControlGateway?: WorkerControlGateway | undefined;
  readonly inflightCommands?: unknown;
  readonly interruptWorkerTurn?:
    | ((
        input: {
          readonly workspaceId: string;
          readonly threadId: string;
          readonly turnId: string;
          readonly requestId: string;
          readonly actor: ActorRef;
        },
        context: AdmittedOperationContext
      ) => Promise<void>)
    | undefined;
  readonly nanoHostSessionAuthority?: NanoHostTransportSessionAuthority | undefined;
}

/** Joins the human credential family to independently admitted storage owners. */
export function createCredentialOperationImplementations(
  owners: InboundCredentialOwners & {
    // A rejected read reaches the caller as a typed storage failure, never as an empty list.
    readonly listNanoHostTransportTokens?: (
      signal?: AbortSignal
    ) => readonly NanoHostTransportTokenRecord[] | Promise<readonly NanoHostTransportTokenRecord[]>;
    readonly revokeNanoHostTransportToken?: (
      tokenId: string,
      context: AdmittedOperationContext
    ) => Promise<void>;
    readonly extensionKeys?: ExtensionKeys;
  }
) {
  const { coreDb, mode } = owners;
  const storage = () => {
    if (!coreDb) {
      throw new OperationError(
        'access_token_storage_unavailable',
        'Access-token storage is unavailable.',
        503
      );
    }
    return coreDb;
  };
  const administratorStorage = () => {
    if (mode !== 'server') {
      throw new OperationError(
        'access_token_admin_server_mode_required',
        'Access-token administration is only available in server mode.',
        404
      );
    }
    return storage();
  };
  const missing = () => new OperationError('credential_not_found', 'Credential not found.', 404);
  const runs = async (userId: string) => {
    const owned: ReturnType<WorkerControlGateway['listCredentialRuns']> = [];
    for (const run of owners.workerControlGateway?.listCredentialRuns() ?? []) {
      const admission = await findSchedulerAdmissionForTurnOffMain(storage().dataRoot, run);
      if (admission && responsibleUserIdForActor(admission.triggerActor) === userId)
        owned.push(run);
    }
    return owned;
  };

  /** A-IDN-12: without the extension a person must still see and end every other credential. */
  const readExtensionKeys = async (context: AdmittedOperationContext) => {
    if (!owners.extensionKeys) return async () => [];
    const failed = (cause: unknown) => {
      logRedactedErrorCause('extension_keys_unavailable', cause);
      return null;
    };
    const limit = Promise.withResolvers<null>();
    const timer = setTimeout(() => limit.resolve(null), EXTENSION_KEYS_LIMIT_MS);
    const decide = await Promise.race([
      owners.extensionKeys.read(context).catch(failed),
      limit.promise,
    ]);
    clearTimeout(timer);
    context.signal?.throwIfAborted();
    await context.recheckAdmission?.();
    return decide && (() => decide().catch(failed));
  };

  const readOptionalServerPolicy = (db: ReturnType<typeof storage>) => {
    try {
      return { policy: readAdmittedServerPolicy(db), unavailable: false as const };
    } catch (error) {
      if (error instanceof OperationError && error.code === 'policy_admission_unavailable') {
        return { policy: null, unavailable: true as const };
      }
      throw error;
    }
  };

  return {
    'credential.list': async (_input, context) => {
      const actor = publicOperationActor(context);
      const db = storage();
      const decideExtensionKeys = await readExtensionKeys(context);
      const { policy: serverPolicy, unavailable: serverPolicyUnavailable } =
        readOptionalServerPolicy(db);
      const initialSnapshot = await readCredentialSnapshotOffMain(db.dataRoot, {
        actor,
        serverMode: owners.mode === 'server',
        delivery: context.delivery,
        ...(serverPolicy ? { serverPolicy } : {}),
        ...(serverPolicyUnavailable ? { serverPolicyUnavailable: true } : {}),
      });
      let transportTokens: readonly NanoHostTransportTokenRecord[] = [];
      let snapshot = initialSnapshot;
      if (owners.listNanoHostTransportTokens && initialSnapshot.administrator) {
        try {
          transportTokens = await owners.listNanoHostTransportTokens(context.signal);
        } catch (error) {
          context.signal?.throwIfAborted();
          throw new OperationError(
            'nanohost_transport_storage_unavailable',
            'NanoHost transport credential storage is unavailable.',
            503,
            { cause: error }
          );
        }
        context.signal?.throwIfAborted();
        await context.recheckAdmission?.();
        const refreshed = readOptionalServerPolicy(db);
        snapshot = await readCredentialSnapshotOffMain(db.dataRoot, {
          actor,
          serverMode: owners.mode === 'server',
          delivery: context.delivery,
          ...(refreshed.policy ? { serverPolicy: refreshed.policy } : {}),
          ...(refreshed.unavailable ? { serverPolicyUnavailable: true } : {}),
        });
      }
      const { administrator, canManageOperationsDelegation } = snapshot;
      const items: InboundCredentialRecord[] = snapshot.tokens.map(
        ({ record, canGrantDelegation, canRevokeDelegation }) => ({
          kind: 'access-token',
          id: record.tokenId,
          record: publicTokenRecord(record),
          integrationId: record.principalRef?.id ?? null,
          ...(record.scope === 'server-admin'
            ? {
                operationsDelegation: {
                  enabled: record.principalRef?.delegation === 'operations',
                  canGrant: canGrantDelegation,
                  canRevoke: canRevokeDelegation,
                },
              }
            : {}),
        })
      );
      for (const session of snapshot.sessions) {
        items.push({
          kind: 'auth-session',
          id: session.id,
          issuedAt: new Date(session.issuedAt).toISOString(),
          expiresAt: new Date(session.expiresAt).toISOString(),
          status: session.expiresAt > Date.now() ? 'active' : 'expired',
          current: actor.kind === 'session' && actor.sessionId === session.id,
        });
      }
      for (const run of await runs(actor.userId)) {
        const turn = await owners.store?.getTurnById?.({
          workspaceId: run.workspaceId,
          turnId: run.turnId,
        });
        items.push({
          kind: 'worker-run',
          id: run.turnId,
          workspaceId: run.workspaceId,
          threadId: run.threadId,
          turnId: run.turnId,
          launchId: run.launchId,
          status: turn && isSealedTurnTerminal(turn.status) ? 'closing' : 'open',
          issuedAt: run.registeredAt,
          expiresAt: null,
        });
      }
      if (administrator) {
        for (const record of transportTokens) {
          items.push({ kind: 'nanohost-transport', id: record.tokenId, record });
        }
      }
      // Every other read is done, so a right that ended meanwhile hides its key.
      const extensionKeys = decideExtensionKeys && (await decideExtensionKeys());
      for (const key of extensionKeys ?? []) items.push({ kind: 'extension-key', ...key });
      return {
        items,
        canManageServerCredentials: administrator,
        canManageOperationsDelegation,
        ...(extensionKeys ? {} : { extensionKeysUnavailable: true as const }),
      };
    },

    'credential.revoke': async (input, context) => {
      const actor = publicOperationActor(context);
      const db = storage();
      const baselineAdmin = owners.mode === 'server' && isCurrentDeploymentAdministrator(db, actor);
      switch (input.kind) {
        case 'access-token': {
          const current = await getOpenKitAccessTokenRecordOffMain(db.dataRoot, input.id);
          if (!current) throw missing();
          let serverPolicy: ReturnType<typeof readAdmittedServerPolicy> = null;
          if (current.ownerUserId !== actor.userId) {
            if (!baselineAdmin) throw missing();
            serverPolicy = readAdmittedServerPolicy(db);
            const snapshot = await readCredentialSnapshotOffMain(db.dataRoot, {
              actor,
              serverMode: owners.mode === 'server',
              delivery: context.delivery,
              ...(serverPolicy ? { serverPolicy } : {}),
            });
            if (!snapshot.administrator) {
              const { code, message, status } = WORKSPACE_ACCESS_DENIED;
              throw new OperationError(code, message, status);
            }
          }
          const result = requireTokenLifecycleResult(
            await applyAccessTokenLifecycleOffMain(
              db.dataRoot,
              {
                kind: 'revoke',
                actor: presentControlFacts(actor),
                tokenId: input.id,
              },
              serverPolicy ? { serverPolicy } : undefined
            )
          );
          if (result.kind !== 'revoke' || !result.record) throw missing();
          return { status: 'revoked' as const };
        }
        case 'auth-session': {
          const exists = await sessionExistsOffMain(db.dataRoot, input.id, actor.userId);
          if (!exists) throw missing();
          await commitBetterAuthStage(db, {
            kind: 'session-owned-delete',
            sessionId: input.id,
            requestActor: presentControlFacts(actor),
          });
          return { status: 'revoked' as const };
        }
        case 'nanohost-transport': {
          if (!baselineAdmin) throw missing();
          const serverPolicy = readAdmittedServerPolicy(db);
          const snapshot = await readCredentialSnapshotOffMain(db.dataRoot, {
            actor,
            serverMode: owners.mode === 'server',
            delivery: context.delivery,
            ...(serverPolicy ? { serverPolicy } : {}),
          });
          if (!snapshot.administrator) {
            const { code, message, status } = WORKSPACE_ACCESS_DENIED;
            throw new OperationError(code, message, status);
          }
          if (!owners.revokeNanoHostTransportToken) {
            throw new OperationError(
              'nanohost_transport_storage_unavailable',
              'NanoHost transport administration is unavailable.',
              503
            );
          }
          await owners.revokeNanoHostTransportToken(input.id, context);
          return { status: 'revoked' as const };
        }
        case 'extension-key': {
          if (!owners.extensionKeys) throw missing();
          try {
            await owners.extensionKeys.end(input.id, context);
          } catch (error) {
            if (error instanceof OperationError && error.status < 500) throw error;
            throw new OperationError(
              'extension_key_end_unconfirmed',
              'OpenKit could not confirm that this key was ended, so its program may still use it. Try again.',
              503,
              { cause: error }
            );
          }
          return { status: 'revoked' as const };
        }
        case 'worker-run': {
          const run = (await runs(actor.userId)).find((candidate) => candidate.turnId === input.id);
          if (!run) throw missing();
          if (!owners.interruptWorkerTurn) {
            throw new OperationError(
              'operation_storage_unavailable',
              'Worker cancellation is unavailable.',
              503
            );
          }
          await context.recheckAdmission?.();
          const existingTurn = await owners.store?.getTurnById?.({
            workspaceId: run.workspaceId,
            turnId: run.turnId,
          });
          if (existingTurn && isSealedTurnTerminal(existingTurn.status)) {
            return { status: 'ending' as const };
          }
          await owners.interruptWorkerTurn(
            {
              workspaceId: run.workspaceId,
              threadId: run.threadId,
              turnId: run.turnId,
              requestId: randomUUID(),
              actor: context.actorRef,
            },
            context
          );
          return {
            status: owners.workerControlGateway?.getSessionSnapshot(run.packageSnapshotId)
              ? ('ending' as const)
              : ('revoked' as const),
          };
        }
      }
    },

    'bootstrap.consume': async (input) => {
      if (mode !== 'server') {
        throw new OperationError(
          'not_found',
          'Server bootstrap is only available in server mode.',
          404
        );
      }
      if (!coreDb) {
        throw new OperationError(
          'bootstrap_unavailable',
          'Server bootstrap storage is unavailable.',
          503
        );
      }
      const consumed = await consumeServerBootstrapToken(coreDb, input);
      if (consumed.status !== 'consumed') {
        if (consumed.status === 'admin_expiry') {
          throw new OperationError(
            'bootstrap_admin_token_expiry',
            'Administrator token expiration must be strictly after the server clock.',
            400
          );
        }
        if (consumed.status === 'unavailable') {
          throw new OperationError(
            'bootstrap_unavailable',
            'Server bootstrap is unavailable.',
            409
          );
        }
        throw new OperationError('bootstrap_invalid', 'Invalid bootstrap token.', 401);
      }
      return { record: publicTokenRecord(consumed.record), token: consumed.secret };
    },

    'user.registration-invite': async (input, context) => {
      const db = administratorStorage();
      const code = randomBytes(32).toString('base64url');
      await commitBetterAuthStage(db, {
        kind: 'registration-invite',
        requestActor: presentControlFacts(publicOperationActor(context)),
        email: input.email.toLowerCase(),
        digest: registrationDigest(code),
        expiresAt: new Date(input.expiresAt),
      });
      return { code };
    },

    'token.create': async (input, context) => {
      const db = administratorStorage();
      const actor = publicOperationActor(context);
      const serverPolicy = readAdmittedServerPolicy(db);
      const ownerUserId = input.ownerUserId ?? actor.userId;
      if (!(await isCanonicalUserActiveOffMain(db.dataRoot, ownerUserId))) {
        throw new OperationError(
          'access_token_owner_invalid',
          'Access token owner must be an exact active canonical user.',
          400
        );
      }
      let record: OpenKitAccessTokenRecord;
      let secret: string;
      try {
        const binding = normalizeOpenKitAccessTokenScope(input.scope, input.workspaceIds);
        const tokenId = allocateEntityId('tok');
        secret = createOpenKitAccessTokenSecret();
        const mutation = requireTokenLifecycleResult(
          await applyAccessTokenLifecycleOffMain(
            db.dataRoot,
            {
              kind: 'issue',
              actor: presentControlFacts(actor),
              ownerUserId,
              scope: binding.scope,
              workspaceIds: binding.workspaceIds,
              expiresAt: input.expiresAt,
              ...(input.forMcpClient === undefined ? {} : { forMcpClient: input.forMcpClient }),
              token: { tokenId, tokenHash: hashOpenKitAccessTokenSecret(secret) },
            },
            serverPolicy ? { serverPolicy } : undefined
          )
        );
        if (mutation.kind !== 'issue') {
          throw new Error('Unexpected canonical token mutation result.');
        }
        record = mutation.record;
      } catch (error) {
        if (error instanceof AccessTokenScopeError) {
          throw new OperationError('access_token_issue_failed', error.message, 400, {
            cause: error,
          });
        }
        throw error;
      }
      return { record: publicTokenRecord(record), token: secret };
    },

    'token.set-delegation': async (input, context) => {
      const db = administratorStorage();
      const serverPolicy = readAdmittedServerPolicy(db);
      let raw: ControlAccessTokenLifecycleResult;
      try {
        raw = await applyAccessTokenLifecycleOffMain(
          db.dataRoot,
          {
            kind: 'delegation',
            actor: presentControlFacts(publicOperationActor(context)),
            ...input,
          },
          serverPolicy ? { serverPolicy } : undefined
        );
      } catch (error) {
        rethrowTokenLifecycleRefusal(error);
      }
      const result = requireTokenLifecycleResult(raw);
      if (result.kind !== 'delegation') throw new Error('Unexpected delegation result.');
      return { tokenId: result.tokenId, enabled: result.enabled };
    },

    'token.rotate': async (input, context) => {
      const db = administratorStorage();
      const actor = publicOperationActor(context);
      const serverPolicy = readAdmittedServerPolicy(db);
      const secret = createOpenKitAccessTokenSecret();
      let raw: ControlAccessTokenLifecycleResult;
      try {
        raw = await applyAccessTokenLifecycleOffMain(
          db.dataRoot,
          {
            kind: 'rotate',
            actor: presentControlFacts(actor),
            tokenId: input.tokenId,
            graceSeconds: input.graceSeconds,
            successor: {
              tokenId: allocateEntityId('tok'),
              tokenHash: hashOpenKitAccessTokenSecret(secret),
            },
          },
          serverPolicy ? { serverPolicy } : undefined
        );
      } catch (error) {
        rethrowTokenLifecycleRefusal(error);
      }
      const mutation = requireTokenLifecycleResult(raw);
      if (mutation.kind !== 'rotate') {
        throw new Error('Unexpected canonical token mutation result.');
      }
      const rotated = mutation.value;
      if (!rotated) {
        throw new OperationError(
          'access_token_not_found',
          'Access token not found or not rotatable.',
          404
        );
      }
      return {
        record: publicTokenRecord(rotated.record),
        rotatedRecord: publicTokenRecord(rotated.rotatedRecord),
        token: secret,
      };
    },

    'token.my-admin-list': (_input, context) =>
      publicOwnedAdminTokens(storage(), publicOperationActor(context).userId),

    'token.my-admin-default': async (input, context) => {
      const db = storage();
      const actor = publicOperationActor(context);
      const result = await setDefaultServerAdminTokenOffMain(db.dataRoot, {
        ownerUserId: actor.userId,
        tokenId: input.tokenId,
      });
      if (!result.updated) {
        throw new OperationError(
          'access_token_default_invalid',
          'Default token must be an owned usable server-admin token.',
          400
        );
      }
      return {
        defaultTokenId: result.defaultTokenId,
        items: result.items.map(publicTokenRecord),
      };
    },
  } satisfies FamilyImplementations<
    typeof ACCESS_TOKEN_OPERATION_DEFINITIONS & typeof INBOUND_CREDENTIAL_OPERATION_DEFINITIONS
  >;
}
