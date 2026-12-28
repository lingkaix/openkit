import { expandRestrictedOperations } from '@openkit/config-schema';
import {
  type PolicyDocumentV1,
  type PolicyPermissionV1Schema,
  policyGroupMemberSet,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import type { z } from 'zod';
import { isServerUserProhibitionStatement } from './default-policy.js';

/** A stored retired switch still closes its successor. No new statement may use it. */
export const RETIRED_SWITCH_ALIASES: Readonly<Record<string, string>> = {
  discord: 'channel',
  notification: 'channel',
};

/** Pre-indexed active Server Policy human prohibition for O(1) per-operation lookup. */
export interface CompiledServerUserProhibition {
  readonly statement: z.infer<typeof PolicyPermissionV1Schema>;
  readonly notAfterMs: number | null;
  readonly expandedOperations: readonly string[];
}

/** Pre-indexed active Workspace Action condition or external-write exception for O(1) lookup. */
export interface CompiledIndexedPermission {
  readonly statement: z.infer<typeof PolicyPermissionV1Schema>;
  readonly notAfterMs: number | null;
}

/**
 * Static compilation index built once per immutable validated Policy document revision.
 *
 * Holds only static facts derived from the frozen document (exposure switches, pre-filtered user
 * prohibitions indexed by operation, Workspace Action conditions, external-write exceptions,
 * author/human IDs, and lazy canonical digest). Live checks (author authority, anchor state,
 * expiry clock, admission snapshot) always run fresh per call.
 */
export interface CompiledPolicyDocument {
  readonly document: PolicyDocumentV1;
  readonly closedExposureGroups: ReadonlySet<string>;
  readonly hasActiveStatements: boolean;
  readonly serverUserProhibitions: readonly CompiledServerUserProhibition[];
  readonly serverUserProhibitionsByOperation: ReadonlyMap<
    string,
    readonly CompiledServerUserProhibition[]
  >;
  /** Active Workspace-anchored human Action conditions keyed by `${workspaceId}\0${action}`. */
  readonly workspaceActionConditions: ReadonlyMap<string, readonly CompiledIndexedPermission[]>;
  /** Active external-action write exceptions keyed by `${workspaceId}\0${origin}\0${connectionId}\0${actionId}\0${actionVersion}`. */
  readonly externalActionWriteExceptions: ReadonlyMap<string, readonly CompiledIndexedPermission[]>;
  readonly authorIds: readonly string[];
  readonly referencedHumanIds: readonly string[];
  /** Computed lazily once on first digest read for this immutable frozen document. */
  digest?: string | undefined;
}

const validatedPolicyDocuments = new WeakMap<object, CompiledPolicyDocument>();
const compiledDocumentIndexes = new WeakMap<object, CompiledPolicyDocument>();

/** Recursively freezes a newly parsed Policy document so cached validation can never go stale. */
export function deepFreezePolicy<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreezePolicy(item);
  } else {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      deepFreezePolicy(entry);
    }
  }
  return value;
}

function compilePolicyDocumentIndex(document: PolicyDocumentV1): CompiledPolicyDocument {
  const closedExposureGroups = new Set<string>();
  let hasActiveStatements = false;
  const serverUserProhibitions: CompiledServerUserProhibition[] = [];
  const byOperation = new Map<string, CompiledServerUserProhibition[]>();
  const workspaceActionConditions = new Map<string, CompiledIndexedPermission[]>();
  const externalActionWriteExceptions = new Map<string, CompiledIndexedPermission[]>();
  const authors = new Set<string>();
  const referencedHumans = new Set<string>();

  // Prime the O(1) group membership Set index once for frozen group arrays.
  if (document.groups && document.groups.length > 0 && Object.isFrozen(document.groups)) {
    policyGroupMemberSet(document.groups, document.groups[0]!.id);
  }

  for (const statement of document.statements) {
    if (statement.state !== 'inactive') {
      hasActiveStatements = true;
    }
    if (statement.author.kind === 'human') {
      authors.add(statement.author.id);
      referencedHumans.add(statement.author.id);
    }
    for (const subject of statement.scope.subjects) {
      if (subject.kind === 'human') referencedHumans.add(subject.id);
    }
    for (const resource of statement.scope.resources) {
      if (resource.kind === 'container' && resource.container.owner.kind === 'user') {
        referencedHumans.add(resource.container.owner.userId);
      }
      if (
        statement.kind === 'permission' &&
        statement.state === 'active' &&
        statement.effect === 'prohibit' &&
        resource.kind === 'container' &&
        resource.container.kind === 'route-group-switch'
      ) {
        closedExposureGroups.add(resource.container.id);
        const successor = RETIRED_SWITCH_ALIASES[resource.container.id];
        if (successor) closedExposureGroups.add(successor);
      }
    }
    if (statement.kind === 'permission' && isServerUserProhibitionStatement(statement)) {
      const notAfterMs =
        statement.lifetime.notAfter !== undefined ? Date.parse(statement.lifetime.notAfter) : null;
      const expandedOperations = expandRestrictedOperations(statement.scope.actions);
      const compiled: CompiledServerUserProhibition = {
        statement,
        notAfterMs,
        expandedOperations,
      };
      serverUserProhibitions.push(compiled);
      for (const op of expandedOperations) {
        let bucket = byOperation.get(op);
        if (!bucket) {
          bucket = [];
          byOperation.set(op, bucket);
        }
        bucket.push(compiled);
      }
    }
    if (
      statement.kind === 'permission' &&
      statement.state === 'active' &&
      statement.grant.kind === 'ordinary' &&
      statement.authority.kind === 'human' &&
      statement.author.kind === 'human' &&
      statement.lifetime.anchor.owner.kind === 'workspace' &&
      statement.lifetime.anchor.kind === 'workspace' &&
      statement.lifetime.anchor.id === statement.lifetime.anchor.owner.workspaceId
    ) {
      const workspaceId = statement.lifetime.anchor.owner.workspaceId;
      const notAfterMs =
        statement.lifetime.notAfter !== undefined ? Date.parse(statement.lifetime.notAfter) : null;
      const indexed: CompiledIndexedPermission = { statement, notAfterMs };
      if (statement.effect === 'prohibit' || statement.effect === 'require_approval') {
        const resource = statement.scope.resources[0];
        const memberRestriction = resource?.kind === 'action' || resource?.kind === 'mcp-tool';
        const rights = memberRestriction
          ? statement.effect === 'prohibit'
            ? ['action.read', 'action.execute', 'action.discover']
            : ['action.read', 'action.execute']
          : statement.scope.actions;
        for (const action of rights) {
          if (
            action !== 'action.discover' &&
            action !== 'action.read' &&
            action !== 'action.execute'
          )
            continue;
          const key = `${workspaceId}\0${action}`;
          let bucket = workspaceActionConditions.get(key);
          if (!bucket) {
            bucket = [];
            workspaceActionConditions.set(key, bucket);
          }
          bucket.push(indexed);
        }
      } else if (
        statement.effect === 'allow' &&
        statement.author.id === statement.authority.userId &&
        statement.lifetime.uses === undefined &&
        statement.scope.actions.length === 1 &&
        statement.scope.actions[0] === 'action.execute' &&
        statement.scope.subjects.length > 0 &&
        statement.scope.subjects.every((subject) => subject.kind === 'human') &&
        statement.scope.resources.length === 1
      ) {
        const resource = statement.scope.resources[0];
        if (resource?.kind === 'external-action' && resource.workspaceId === workspaceId) {
          const key = [
            workspaceId,
            resource.actionOrigin,
            resource.connectionId,
            resource.actionId,
            resource.actionVersion,
          ].join('\0');
          let bucket = externalActionWriteExceptions.get(key);
          if (!bucket) {
            bucket = [];
            externalActionWriteExceptions.set(key, bucket);
          }
          bucket.push(indexed);
        }
      }
    }
  }

  return {
    document,
    closedExposureGroups,
    hasActiveStatements,
    serverUserProhibitions,
    serverUserProhibitionsByOperation: byOperation,
    workspaceActionConditions,
    externalActionWriteExceptions,
    authorIds: [...authors],
    referencedHumanIds: [...referencedHumans],
  };
}

/**
 * Returns the already-validated frozen document when `input` is an exact deep-frozen Policy
 * previously returned by `validatePolicyDocument`, or `undefined` for any unvalidated or mutable
 * caller object.
 */
export function getValidatedPolicyDocument(input: unknown): CompiledPolicyDocument | undefined {
  if (input === null || typeof input !== 'object') return undefined;
  return validatedPolicyDocuments.get(input);
}

/**
 * Deep-freezes a freshly validated Policy document, compiles its static index once, and registers
 * it for O(1) re-validation hits. Only `validatePolicyDocument` may call this.
 */
export function registerValidatedPolicyDocument(document: PolicyDocumentV1): PolicyDocumentV1 {
  const frozen = deepFreezePolicy(document);
  if (!validatedPolicyDocuments.has(frozen)) {
    const compiled = compilePolicyDocumentIndex(frozen);
    validatedPolicyDocuments.set(frozen, compiled);
    compiledDocumentIndexes.set(frozen, compiled);
  }
  return frozen;
}

/**
 * Deep-freezes an already-parsed Workspace Policy document and caches its static read-only index
 * without marking it as `validatePolicyDocument`-validated.
 */
export function registerCompiledPolicyDocument(document: PolicyDocumentV1): PolicyDocumentV1 {
  const frozen = deepFreezePolicy(document);
  if (!compiledDocumentIndexes.has(frozen)) {
    compiledDocumentIndexes.set(frozen, compilePolicyDocumentIndex(frozen));
  }
  return frozen;
}

/**
 * Returns the static compilation index for `document`: O(1) on every registered frozen document,
 * and computed on the fly without caching for mutable caller-constructed test documents.
 */
export function compiledPolicyDocument(document: PolicyDocumentV1): CompiledPolicyDocument {
  return (
    validatedPolicyDocuments.get(document) ??
    compiledDocumentIndexes.get(document) ??
    compilePolicyDocumentIndex(document)
  );
}

/**
 * Returns the canonical `policyDigest(document)`, memoized once on registered frozen documents
 * and computed fresh on mutable documents.
 */
export function compiledPolicyDigest(document: PolicyDocumentV1): string {
  const cached = validatedPolicyDocuments.get(document) ?? compiledDocumentIndexes.get(document);
  if (!cached) return policyDigest(document);
  if (cached.digest === undefined) {
    cached.digest = policyDigest(document);
  }
  return cached.digest;
}
