import { HTTPException } from 'hono/http-exception';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { ControlAccessTokenIssuerRefSchema } from '../storage/access-token-verification-codecs.js';
import { ControlProductPreconditionError } from '../storage/control-product-writer.js';
import { presentControlFacts } from '../storage/control-store-input.js';
import type { CoreDb } from '../storage/db.js';
import { resolveWorkspaceMembershipRelation } from '../workspace-sharing.js';
import type {
  ControlAccessTokenLifecycle,
  ControlAccessTokenLifecycleResult,
} from './access-token-lifecycle-codecs.js';
import {
  DeploymentAdminRequiredError,
  getOpenKitAccessTokenRecord,
  insertOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
  rotateOpenKitAccessTokenRecord,
} from './access-token-store.js';
import { readBootstrapAuthority, setOperationsDelegation } from './administrator-delegation.js';
import { auditAuthenticationFromActor } from './audit-attribution.js';
import { isCanonicalUserActive } from './canonical-user-records.js';
import {
  currentAccessTokenActor,
  evaluateProductAuthorization,
  permitsNativeEntry,
} from './operation-authorizer.js';

/** Repeats current Core authority, then applies the original canonical tuple in its native savepoint. */
export function applyControlAccessTokenLifecycle(
  coreDb: CoreDb,
  input: ControlAccessTokenLifecycle,
  auditDelegation?: (event: {
    actor: ReturnType<typeof currentAccessTokenActor>;
    authentication: ReturnType<typeof auditAuthenticationFromActor>;
    enabled: boolean;
    tokenId: string;
  }) => void
): ControlAccessTokenLifecycleResult {
  if (coreDb.scope !== 'core' || !coreDb.sqlite.inTransaction)
    throw new ControlProductPreconditionError();
  const actor = presentControlFacts(input.actor);
  const operation = {
    issue: 'token.create',
    rotate: 'token.rotate',
    revoke: 'credential.revoke',
    delegation: 'token.set-delegation',
  } as const;
  if (
    !permitsNativeEntry(
      coreDb,
      actor,
      operation[input.kind],
      input.kind === 'issue' ? { scope: input.scope, forMcpClient: input.forMcpClient } : {},
      input.kind === 'delegation' ? readBootstrapAuthority(coreDb, actor) : undefined
    )
  )
    return { kind: 'denied', code: 'core.auth.scope_forbidden' };
  const target =
    input.kind === 'revoke' &&
    getOpenKitAccessTokenRecord(coreDb, input.tokenId)?.ownerUserId === input.actor.userId
      ? { kind: 'user' as const }
      : { kind: 'server' as const };
  // Main admission is not a grant across FIFO waiting. Reuse its exact current
  // server/api.call/mutating predicate, including credential and User eligibility.
  try {
    if (
      evaluateProductAuthorization(
        coreDb,
        presentControlFacts(input.actor),
        target,
        'api.call',
        true
      ).effect !== 'allow'
    )
      return { kind: 'denied', code: WORKSPACE_ACCESS_DENIED.code };
  } catch (error) {
    if (error instanceof DeploymentAdminRequiredError)
      return { kind: 'denied', code: 'deployment_admin_required' };
    if (error instanceof HTTPException && error.status === 403)
      return { kind: 'denied', code: WORKSPACE_ACCESS_DENIED.code };
    throw error;
  }
  if (input.kind === 'delegation') {
    if (!auditDelegation || !setOperationsDelegation(coreDb, actor, input.tokenId, input.enabled))
      return { kind: 'denied', code: 'core.auth.scope_forbidden' };
    auditDelegation({
      actor:
        actor.kind === 'token'
          ? currentAccessTokenActor(coreDb, actor)
          : { kind: 'user', id: actor.userId },
      authentication: auditAuthenticationFromActor(actor),
      enabled: input.enabled,
      tokenId: input.tokenId,
    });
    return { kind: 'delegation', tokenId: input.tokenId, enabled: input.enabled };
  }
  if (input.kind === 'issue') {
    if (!isCanonicalUserActive(coreDb, input.ownerUserId))
      return { kind: 'denied', code: 'access_token_owner_invalid' };
    if (
      input.workspaceIds.some(
        (id) => resolveWorkspaceMembershipRelation(coreDb, id, input.ownerUserId) === null
      )
    )
      return { kind: 'denied', code: 'core.auth.scope_forbidden' };
    return {
      kind: 'issue',
      record: insertOpenKitAccessTokenRecord(coreDb, {
        ...input.token,
        ownerUserId: input.ownerUserId,
        principalRef:
          input.forMcpClient || input.scope === 'user' || actor.kind === 'token'
            ? { kind: 'integration', id: input.token.tokenId }
            : null,
        issuerRef: ControlAccessTokenIssuerRefSchema.parse(
          input.actor.kind === 'token'
            ? { kind: 'token', id: input.actor.tokenId }
            : { kind: 'user', id: input.actor.userId }
        ),
        scope: input.scope,
        workspaceIds: input.workspaceIds,
        issuedAt: new Date().toISOString(),
        expiresAt: input.expiresAt,
      }),
    };
  }
  if (input.kind === 'revoke')
    return { kind: 'revoke', record: revokeOpenKitAccessTokenRecord(coreDb, input.tokenId) };
  return {
    kind: 'rotate',
    value: rotateOpenKitAccessTokenRecord(coreDb, input.tokenId, {
      graceSeconds: input.graceSeconds,
      successor: input.successor,
    }),
  };
}
