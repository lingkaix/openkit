import type { PolicyModeV1Schema, PolicyStageV1Schema } from '@openkit/protocol';
import type { z } from 'zod';

/** Release-coupled authentication procedures; actual authority remains server-owned. */
export type OperationCredential =
  | 'bootstrap-secret'
  | 'local-user'
  | 'user-session'
  | 'user-bearer'
  | 'deployment-administrator'
  | 'worker-package'
  | 'coordinator';
/** Existing policy vocabulary consumed by the server authorizer. */
export type OperationPolicy =
  | 'action.discover'
  | 'action.execute'
  | 'action.read'
  | 'api.call'
  | 'deployment.recover'
  | 'invitation.respond'
  | 'approval.respond'
  | 'artifact.read'
  | 'artifact.write'
  | 'audit.read'
  | 'knowledge.propose'
  | 'knowledge.read'
  | 'knowledge.write'
  | 'llm.gateway.use'
  | 'membership.manage'
  | 'network.egress'
  | 'review.apply'
  | 'runtime.launch'
  | 'thread.read'
  | 'tool.grant'
  | 'tool.use'
  | 'turn.run'
  | 'vault.admin'
  | 'vault.delegate-refresh'
  | 'vault.use'
  | 'workspace.configure'
  | 'workspace.export'
  | 'workspace.leave'
  | 'workspace.lifecycle'
  | 'workspace.read'
  | 'workspace.write';
/** Scope selection never infers a record owner from an input field or operation name. */
export type OperationScope =
  | { readonly kind: 'server' | 'user' | 'authorized-workspace-set' | 'actor-quick-chat-workspace' }
  | { readonly kind: 'body-workspace'; readonly field: string }
  | {
      readonly kind: 'opaque-child-workspace';
      readonly childOwner: 'automation';
      readonly childField: string;
    }
  | {
      readonly kind: 'opaque-child-workspace';
      readonly childOwner: 'pending-request';
      readonly field: string;
      readonly childField: string;
    }
  | {
      readonly kind: 'opaque-child-workspace';
      readonly childOwner: 'turn';
      readonly childField: string;
    }
  | {
      readonly kind: 'opaque-child-workspace';
      readonly childOwner: 'scheduler-attempt';
      readonly childField: string;
    };
/** Closed target strategies; record availability and effects remain with each owner. */
export type OperationTarget =
  | {
      readonly kind:
        | 'workspace'
        | 'authorized-workspaces'
        | 'automation'
        | 'workspace-deletion'
        | 'workspace-schema'
        | 'deleted-workspace'
        | 'deployment'
        | 'configured-runtime-target';
    }
  | {
      readonly kind: 'server';
      readonly field?: string;
      /** Primary Server Policy family; omission selects ordinary administration. */
      readonly family?: 'administration' | 'mcp' | 'knowledge';
    }
  | { readonly kind: 'user'; readonly field?: string }
  | {
      readonly kind:
        | 'workspace-light-app'
        | 'invitation'
        | 'workspace-invitation'
        | 'workspace-member'
        | 'scheduler-admission';
      readonly field: string;
    }
  | {
      readonly kind: 'addressed-thread';
      readonly threadField: string;
      readonly missing?: 'not-found';
    }
  | { readonly kind: 'optional-addressed-thread'; readonly threadField: string }
  | ({
      readonly kind: 'addressed-turn';
      readonly threadField: string;
      readonly turnField: string;
    } & (
      | { readonly lineage: 'turn'; readonly missing?: 'not-found' | 'interrupt-failed' }
      | { readonly lineage: 'recovery-checkpoint'; readonly missing?: 'not-found' }
    ));
/** Mutation admission is separate from primary authorization scope. */
export type OperationMutationTarget = {
  readonly kind: 'body-workspace' | 'invitation-workspace';
  readonly field: string;
};
/** Closed response framing facts with current JSON and MCP consumers. */
export interface OperationProjectionFacts {
  /** Source-only resource availability; never a caller grant or transport binding. */
  readonly exposure?:
    | { readonly kind: 'switchable'; readonly owner: string; readonly group: string }
    | { readonly kind: 'independent'; readonly owner: string };
  readonly binding: 'json' | 'streaming';
  /** Owner-declared binary framing accepted alongside the operation's JSON input. */
  readonly binaryRequestBody?: {
    readonly mediaType: string;
    readonly description: string;
  };
  readonly returnsOneTimeSecret: boolean;
  readonly successStatus: 200 | 201 | 202 | 204;
  readonly successStatuses?: readonly (200 | 201 | 202 | 204)[];
  readonly invalidInputCode?: string;
}
/** Stages of one Core-held operation; completion cannot undo a released effect. */
export type OperationStage = z.infer<typeof PolicyStageV1Schema>;
/** Crossing attributes classify boundaries without supplying access rights. */
export type OperationCrossing =
  | 'admission'
  | 'disclosure'
  | 'dispatch'
  | 'ingress'
  | 'mutation'
  | 'administration'
  | 'decision';
/** Closed modes accepted by the native owner's participant contract. */
export type OperationParticipationMode = z.infer<typeof PolicyModeV1Schema>;
/** Core-mediated native contracts have no implicit HTTP, CLI or model projection. */
export interface OperationInsertionPoints {
  readonly crossings: readonly OperationCrossing[];
  readonly stages: readonly OperationStage[];
  readonly modes: readonly OperationParticipationMode[];
  readonly participantKinds: readonly ('deterministic' | 'agent')[];
  /** Supported deciding outputs and failure dispositions at this operation's actual owner. */
  readonly gateResults: readonly ('allow' | 'deny' | 'escalate')[];
  readonly gateFailures: readonly ('error' | 'escalate-to-human')[];
}

/** Declared operation promise; metadata never grants invocation or authority. */
export type OperationStability = 'settled' | 'release-coupled' | 'experimental';

/** Core-mediated native contracts have no implicit HTTP, CLI or model projection. */
export interface NativeOperationDefinition extends OperationInsertionPoints {
  readonly exposure?: OperationProjectionFacts['exposure'];
  readonly binding: 'native';
  readonly stability: OperationStability;
  readonly description: string;
  /** Native variants may select between closed object forms without adding a public route. */
  readonly inputSchema: z.ZodObject | z.ZodUnion;
  readonly outputSchema: z.ZodType;
  readonly policyOperation: OperationPolicy;
}

/** Browser-safe declaration vocabulary; no live dependencies or authority facts. */
export interface OperationDefinition extends OperationProjectionFacts {
  readonly stability: OperationStability;
  /** Existing Policy-owned stage semantics, when implemented by this operation's native owner. */
  readonly insertionPoints?: OperationInsertionPoints;
  readonly description: string;
  readonly inputSchema: z.ZodObject;
  readonly outputSchema: z.ZodType;
  readonly credentials:
    | readonly ['bootstrap-secret']
    | readonly Exclude<OperationCredential, 'bootstrap-secret'>[];
  readonly scope: OperationScope;
  readonly target: OperationTarget;
  readonly mutationTarget?: OperationMutationTarget;
  readonly policyOperation: OperationPolicy;
  readonly mutating: boolean;
  /** Promote this operation to its own public remote MCP tool instead of a fallback router. */
  readonly remoteMcp?: 'native';
  readonly inputSensitivity?: 'secret stdin';
}

/** Concrete intersections preserve every included table's exact keys and signatures. */
type Intersect<T> = (T extends unknown ? (value: T) => void : never) extends (
  value: infer I
) => void
  ? I
  : never;
/** Static composition rejects collisions before any projection or handler can run. */
export function composeOperationTables<const T extends readonly object[]>(
  ...tables: T
): Intersect<T[number]> {
  const result: Record<string, unknown> = {};
  for (const table of tables) {
    for (const [id, value] of Object.entries(table)) {
      if (Object.hasOwn(result, id)) throw new Error(`Duplicate operation id: ${id}`);
      if (
        value &&
        typeof value === 'object' &&
        'credentials' in value &&
        Array.isArray(value.credentials) &&
        value.credentials.includes('bootstrap-secret') &&
        !operationUsesBootstrapSecret(value as { credentials: readonly string[] })
      )
        throw new Error(`Bootstrap-secret credential must be exclusive: ${id}`);
      result[id] = value;
    }
  }
  return result as Intersect<T[number]>;
}

/** Result eligibility does not grant admission or widen immutable worker supply. */
export function operationMcpEligible(
  definition: OperationProjectionFacts & { readonly credentials: readonly OperationCredential[] }
): boolean {
  return (
    definition.binding === 'json' &&
    definition.returnsOneTimeSecret === false &&
    definition.credentials.some(
      (credential) => credential !== 'local-user' && credential !== 'user-session'
    )
  );
}

/** Selects the actorless bootstrap procedure only from an exclusive credential declaration. */
export function operationUsesBootstrapSecret(definition: {
  readonly credentials: readonly string[];
}): boolean {
  return definition.credentials.length === 1 && definition.credentials[0] === 'bootstrap-secret';
}
