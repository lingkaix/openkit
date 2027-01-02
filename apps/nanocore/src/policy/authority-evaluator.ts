import type { ProductOperation } from '@openkit/config-schema';
import type { PolicyDecision } from '@openkit/policy-kernel';
import { evaluateOpenKitAccessTokenUsability } from '../auth/access-token.js';
import {
  accessTokenActor,
  type CurrentDeploymentAdminAuthority,
  DeploymentAdminRequiredError,
  type OpenKitAccessTokenRecord,
} from '../auth/access-token-store.js';
import type { Actor } from '../auth/identity.js';
import { credentialLimits, type EntryFacts, entryClasses } from './default-policy.js';
import {
  evaluatePolicyKernel,
  type ProductAccessTarget,
  type ProductPolicyInput,
} from './workspace-access.js';

/** Raw authority target evaluated against an `AuthorityFactReader`. */
export type AuthorityEvaluationTarget =
  | { readonly kind: 'user'; readonly userId?: string }
  | { readonly kind: 'invitation'; readonly invitationId: string }
  | { readonly kind: 'server'; readonly family?: string | undefined }
  | {
      readonly kind: 'workspace';
      readonly workspaceId: string;
      readonly deletionAccess?: true;
    };

/**
 * Single authority-fact port shared by the Main authority snapshot and off-Main SQLite tx paths.
 * Snapshot implementations throw 503 on missing facts; tx implementations read strictly inside `tx`.
 */
export interface AuthorityFactReader {
  isUserActive(userId: string): boolean;
  readUserKind(userId: string): string | null;
  readOwnedServerAdminTokens(userId: string): {
    readonly active: boolean;
    readonly tokens: readonly OpenKitAccessTokenRecord[];
    /** Read only when a usable Token exists, because a stored default can be unreadable. */
    readonly defaultTokenId: () => string | null;
  };
  readToken(tokenId: string): OpenKitAccessTokenRecord | null;
  readLineageToken(tokenId: string): OpenKitAccessTokenRecord | null;
  assertLineageRoot?(tokenId: string): void;
  readSession(
    sessionId: string
  ): { readonly userId: string; readonly expiresAt: number } | undefined;
  readWorkspaceTarget?(
    workspaceId: string,
    actorUserId: string,
    deletionAccess?: true
  ): Extract<ProductAccessTarget, { kind: 'workspace' }>;
  readInvitationInvitee?(invitationId: string, now: Date): string | null;
}

/** Walks one Token's active, acyclic issuer lineage using the caller's fact reader. */
export function readTokenLineage(
  reader: AuthorityFactReader,
  token: OpenKitAccessTokenRecord,
  now: Date
): { issuers: OpenKitAccessTokenRecord[]; terminalUserId: string | null } | null {
  reader.assertLineageRoot?.(token.tokenId);
  if (token.scope === 'user' && !token.principalRef) return null;
  if (token.principalRef?.delegation) {
    if (token.scope !== 'server-admin' || token.principalRef.id !== token.tokenId) return null;
  } else if (token.principalRef) {
    const root = reader.readLineageToken(token.principalRef.id);
    if (
      token.scope === 'server-admin' ||
      !root ||
      root.principalRef?.id !== token.principalRef.id ||
      root.ownerUserId !== token.ownerUserId
    )
      return null;
  }
  const issuers: OpenKitAccessTokenRecord[] = [];
  const visited = new Set<string>();
  let current = token;
  let delegatedOwner: string | null = null;
  for (let depth = 0; depth < 64; depth += 1) {
    if (
      visited.has(current.tokenId) ||
      !reader.isUserActive(current.ownerUserId) ||
      !evaluateOpenKitAccessTokenUsability(current, now).usable
    )
      return null;
    visited.add(current.tokenId);
    if (current.principalRef?.delegation === 'operations') {
      if (current.scope !== 'server-admin' || current.principalRef.id !== current.tokenId)
        return null;
      delegatedOwner = current.ownerUserId;
    }
    const issuer = current.issuerRef;
    if (!issuer) {
      if (delegatedOwner) return { issuers, terminalUserId: delegatedOwner };
      return token.principalRef ? null : { issuers, terminalUserId: null };
    }
    if (issuer.kind === 'user')
      return reader.isUserActive(issuer.id) ? { issuers, terminalUserId: issuer.id } : null;
    const next = reader.readLineageToken(issuer.id);
    if (!next) return null;
    issuers.push(next);
    current = next;
  }
  return null;
}

/** Resolves the non-secret server-admin Token id granting derived session admin authority. */
export function resolveSessionAdminToken(
  reader: AuthorityFactReader,
  ownerUserId: string,
  now: Date
): string | null {
  const { active, tokens, defaultTokenId } = reader.readOwnedServerAdminTokens(ownerUserId);
  if (!active) return null;
  const usable = tokens.filter(
    (token) =>
      evaluateOpenKitAccessTokenUsability(token, now).usable &&
      readTokenLineage(reader, token, now) !== null
  );
  if (usable.length === 0) return null;
  const chosen = defaultTokenId();
  if (chosen && usable.some((token) => token.tokenId === chosen)) return chosen;
  return usable[0]?.tokenId ?? null;
}

/** Rechecks current deployment-administrator authority from the caller's fact reader. */
export function requireDeploymentAdmin(
  reader: AuthorityFactReader,
  actor: Actor | undefined,
  now = new Date()
): CurrentDeploymentAdminAuthority {
  if (!actor || !reader.isUserActive(actor.userId)) throw new DeploymentAdminRequiredError();
  if (actor.kind === 'local') return { tokenId: null, userId: actor.userId };
  if (actor.kind === 'session') {
    if (!actor.adminTokenId) throw new DeploymentAdminRequiredError();
    const tokenId = resolveSessionAdminToken(reader, actor.userId, now);
    if (tokenId) return { tokenId, userId: actor.userId };
    throw new DeploymentAdminRequiredError();
  }
  if (!actor.tokenId || actor.tokenScope !== 'server-admin')
    throw new DeploymentAdminRequiredError();
  const token = reader.readToken(actor.tokenId);
  if (
    token?.ownerUserId === actor.userId &&
    token.scope === 'server-admin' &&
    evaluateOpenKitAccessTokenUsability(token, now).usable &&
    readTokenLineage(reader, token, now) !== null
  )
    return { tokenId: token.tokenId, userId: actor.userId };
  throw new DeploymentAdminRequiredError();
}

export function isDeploymentAdministrator(
  reader: AuthorityFactReader,
  actor: Actor,
  now = new Date()
): boolean {
  try {
    requireDeploymentAdmin(reader, actor, now);
    return true;
  } catch (error) {
    if (error instanceof DeploymentAdminRequiredError) return false;
    throw error;
  }
}

/** Rechecks presented session or bearer Token usability from the caller's fact reader. */
export function isCredentialUsable(
  reader: AuthorityFactReader,
  actor: Actor,
  now = new Date()
): boolean {
  if (actor.kind === 'session' && actor.sessionId) {
    const session = reader.readSession(actor.sessionId);
    return (
      session?.userId === actor.userId &&
      session.expiresAt > now.getTime() &&
      reader.isUserActive(actor.userId)
    );
  }
  if (actor.kind !== 'token') return true;
  if (!actor.tokenId || !actor.tokenScope || !reader.isUserActive(actor.userId)) return false;
  const token = reader.readToken(actor.tokenId);
  return (
    token?.ownerUserId === actor.userId &&
    token.scope === actor.tokenScope &&
    (actor.tokenWorkspaceIds ?? []).every((id) => token.workspaceIds.includes(id)) &&
    evaluateOpenKitAccessTokenUsability(token, now).usable &&
    readTokenLineage(reader, token, now) !== null
  );
}

/** Reads retained human eligibility facts without presenting a live caller credential. */
export function isServerPolicyAuthorEligible(
  reader: AuthorityFactReader,
  humanId: string,
  now: Date
): boolean {
  if (!Number.isFinite(now.getTime())) return false;
  const kind = reader.readUserKind(humanId);
  if (!kind || !['local', 'human'].includes(kind)) return false;
  return (
    reader.isUserActive(humanId) &&
    (kind === 'local' || resolveSessionAdminToken(reader, humanId, now) !== null)
  );
}

export function readAccessTokenActor(reader: AuthorityFactReader, actor: Actor) {
  const token = actor.kind === 'token' && actor.tokenId ? reader.readToken(actor.tokenId) : null;
  if (!token || token.ownerUserId !== actor.userId)
    throw new Error('Access-token attribution requires the current owner.');
  return accessTokenActor(token);
}

/** Builds the primary Policy Kernel input from the caller's fact reader. */
export function readProductAuthInput(
  reader: AuthorityFactReader,
  actor: Actor,
  target: AuthorityEvaluationTarget,
  operation: string,
  mutating = false,
  now = new Date()
): ProductPolicyInput {
  const administrator = isDeploymentAdministrator(reader, actor, now);
  const currentTarget: ProductAccessTarget =
    target.kind === 'workspace'
      ? reader.readWorkspaceTarget!(target.workspaceId, actor.userId, target.deletionAccess)
      : target.kind === 'user'
        ? {
            kind: 'user',
            ...(target.userId !== undefined ? { userId: target.userId } : {}),
            active: reader.isUserActive(target.userId ?? actor.userId),
            ...(target.userId === undefined && actor.selfMemoryAccess
              ? { memory: actor.selfMemoryAccess }
              : {}),
          }
        : target.kind === 'invitation'
          ? {
              ...target,
              inviteeUserId: reader.readInvitationInvitee!(target.invitationId, now),
            }
          : target;
  return {
    facts: {
      userId: actor.userId,
      activeUser: reader.isUserActive(actor.userId),
      administrator,
      credential: {
        kind: actor.kind,
        current: isCredentialUsable(reader, actor, now),
        ...credentialLimits(actor, target.kind === 'workspace' ? target.workspaceId : undefined),
      },
    },
    target: currentTarget,
    operation,
    mutating,
  };
}

/** Reads actual client binding and issuer-chain Policy Kernel inputs before the refusal boundary. */
export function readClientAuthorityInputs(
  reader: AuthorityFactReader,
  actor: Actor,
  target: AuthorityEvaluationTarget,
  operation: string,
  mutating: boolean,
  now: Date
) {
  const token = actor.kind === 'token' && actor.tokenId ? reader.readToken(actor.tokenId) : null;
  if (!token?.principalRef || token.principalRef.delegation) return null;
  const lineage = readTokenLineage(reader, token, now);
  const issuerChain = lineage?.terminalUserId
    ? [
        ...lineage.issuers.map((issuer) => ({
          principal: accessTokenActor(issuer),
          active:
            reader.isUserActive(issuer.ownerUserId) &&
            evaluateOpenKitAccessTokenUsability(issuer, now).usable,
          input: readProductAuthInput(
            reader,
            {
              kind: 'token',
              userId: issuer.ownerUserId,
              tokenId: issuer.tokenId,
              tokenScope: issuer.scope,
              tokenWorkspaceIds: issuer.workspaceIds,
            },
            target,
            operation,
            mutating,
            now
          ),
        })),
        (() => {
          const issuerUserId = lineage.terminalUserId!;
          const current = readProductAuthInput(
            reader,
            { kind: 'session', userId: issuerUserId },
            target,
            operation,
            mutating,
            now
          );
          return {
            principal: { kind: 'user' as const, id: issuerUserId },
            active: reader.isUserActive(issuerUserId),
            input: {
              ...current,
              facts: {
                ...current.facts,
                administrator: isServerPolicyAuthorEligible(reader, issuerUserId, now),
                credential: {
                  kind: 'retained-author' as const,
                  current: reader.isUserActive(issuerUserId),
                  workspaceBound: true,
                  readOnly: false,
                },
              },
            },
          };
        })(),
      ]
    : null;
  const current = readProductAuthInput(reader, actor, target, operation, mutating, now);
  return {
    binding: {
      principal: {
        kind: 'integration' as const,
        id: token.principalRef.id,
        responsibleUserId: token.ownerUserId,
      },
      principalOwnerUserId: token.ownerUserId,
      token,
    },
    operation,
    target: current.target,
    native: { workspaceScoped: target.kind === 'workspace', mutating },
    issuerChain,
  };
}

/** Evaluates primary Policy Kernel authority and, when present, its Integration/issuer-chain intersection. */
export function evaluateWithClientAuthority(
  input: ProductPolicyInput,
  clientAuthority: ReturnType<typeof readClientAuthorityInputs>,
  options?: Pick<ProductPolicyInput, 'context' | 'delegatedRefresh' | 'serverPolicy'>
): PolicyDecision {
  const extra = {
    ...(options?.context ? { context: options.context } : {}),
    ...(options?.delegatedRefresh ? { delegatedRefresh: options.delegatedRefresh } : {}),
    ...(options?.serverPolicy ? { serverPolicy: options.serverPolicy } : {}),
  };
  const userKernel = evaluatePolicyKernel({ ...input, ...extra });
  if (!clientAuthority) return userKernel;
  return evaluatePolicyKernel({
    ...clientAuthority,
    userKernel,
    issuerChain:
      clientAuthority.issuerChain?.map(({ input: issuerInput, ...issuer }) => ({
        ...issuer,
        kernel: evaluatePolicyKernel({ ...issuerInput, ...extra }),
      })) ?? null,
  });
}

export function permitsCredentialCeilings(
  principal: string,
  operation: ProductOperation,
  ceilings: readonly (readonly [string, boolean])[]
): boolean {
  try {
    return evaluatePolicyKernel({ principal, operation, ceilings }).effect === 'allow';
  } catch {
    return false;
  }
}

/** Returns the first failing named entry-class limit, or null when the caller passes. */
export function refusedEntryClass(facts: EntryFacts): string | null {
  const ceilings = entryClasses(facts);
  if (!ceilings.length) return null;
  if (permitsCredentialCeilings(facts.principal, facts.policyOperation, ceilings)) return null;
  return ceilings.find(([, allowed]) => !allowed)?.[0] ?? 'policy';
}

/** An unclassified entry still requires its ordinary resource decision. */
export function permitsEntry(facts: EntryFacts): boolean {
  return refusedEntryClass(facts) === null;
}
