import type {
  ApiOperationId,
  ApiOperationMetadata,
  OperationCrossing,
  OperationExposure,
  OperationInsertionPoints,
  OperationParticipationMode,
  OperationPolicy,
  OperationScope,
  OperationStage,
  OperationTarget,
} from '@openkit/protocol/operations';
import { OPERATION_METADATA } from '@openkit/protocol/operations';
import type { z } from 'zod';

export type {
  OperationCrossing,
  OperationExposure,
  OperationInsertionPoints,
  OperationParticipationMode,
  OperationPolicy,
  OperationScope,
  OperationStage,
  OperationTarget,
};

/** Release-coupled authentication procedures; actual authority remains server-owned. */
export type OperationCredential =
  | 'bootstrap-secret'
  | 'local-user'
  | 'user-session'
  | 'user-bearer'
  | 'deployment-administrator'
  | 'worker-package'
  | 'coordinator';
/** Mutation admission is separate from primary authorization scope. */
export type OperationMutationTarget = {
  readonly kind: 'body-workspace' | 'invitation-workspace';
  readonly field: string;
};
/** Closed response framing facts with current JSON and MCP consumers. */
export interface OperationProjectionFacts {
  /** Source-only resource availability; never a caller grant or transport binding. */
  readonly exposure?: OperationExposure;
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

type ApiImplementation = Omit<OperationDefinition, keyof ApiOperationMetadata> & {
  readonly [K in keyof ApiOperationMetadata]?: never;
};

type ApiFamily<T> = {
  readonly [Id in keyof T]: T[Id] &
    Omit<(typeof OPERATION_METADATA)[Id & ApiOperationId], 'exactRepeat'>;
};

/** Join each transport declaration to its own Protocol facts before any family reader sees it. */
export function defineApiOperations<const T extends Record<string, ApiImplementation>>(
  implementations: T & Record<Exclude<keyof T, ApiOperationId>, never>
): ApiFamily<T> {
  return Object.fromEntries(
    Object.entries<ApiImplementation>(implementations).map(([id, implementation]) => {
      if (!Object.hasOwn(OPERATION_METADATA, id)) {
        throw new Error(`Missing static operation metadata for ${id}.`);
      }
      // Exact repeat guides the caller only. It does not change the published operation.
      const { exactRepeat: _exactRepeat, ...metadata }: ApiOperationMetadata =
        OPERATION_METADATA[id as ApiOperationId];
      return [id, { ...implementation, ...metadata }];
    })
  ) as ApiFamily<T>;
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
