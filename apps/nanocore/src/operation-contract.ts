import type {
  JsonOperationId,
  OPERATION_DEFINITIONS,
  OperationInput,
  OperationOutput,
} from '@openkit/app-api-schemas';
import type { ActorRef, AuditEvent, DelegatedBy } from '@openkit/protocol';
import type { z } from 'zod';
import type { Actor } from './auth/identity.js';
import { OperationError } from './operation-error.js';
import type {
  ActionAuthorityCaller,
  EvaluateActionAuthorityInput,
} from './policy/action-conditions.js';
import type { AdmittedConfigAuthority } from './policy/config-scope-authority.js';
import type { ActionAuthorityDecision } from './policy/policy-port.js';
import type { SchedulerExecutionLineage } from './runtime/scheduler-records.js';
import type { StorageCaller } from './storage/storage-caller.js';

/** Request-local facts supplied only by trusted entry assembly. */
export interface OperationRequestFacts {
  /** Trusted transport currentness repeated around admission waits; never operation JSON. */
  readonly recheckEntry?: () => void | Promise<void>;
  /** Existing querying lineage supplied by internal assembly, never an operation payload. */
  readonly queryContext?: {
    readonly threadId: string;
    readonly turnId?: string;
    /** Set when the call passes on the message of this Turn, whose files then go with it. */
    readonly givesFiles?: true;
  };

  /** Server-validated public request identity supplied only by the trusted HTTP entry. */
  readonly publicRequestId?: string;
  readonly signal?: AbortSignal;
  readonly delivery?: 'human' | 'model';
  /**
   * Set only by the remote MCP entry: an outside agent wrote this input, so what it brings can carry
   * words that the person did not write. It gives and takes no authority.
   */
  readonly ingress?: 'remote-mcp';
  readonly observeSuccessStatus?: (status: 200 | 201 | 202 | 204) => void;
}
/** Trusted entry context, constructed by authentication or Worker supply assembly. */
export type OperationInvocationContext = OperationRequestFacts &
  (
    | { readonly kind: 'bootstrap' }
    | { readonly kind: 'public'; readonly actor: Actor }
    | {
        readonly kind: 'coordinator';
        readonly actor: Actor;
        readonly workspaceId: string;
        readonly threadId: string;
        readonly goalId: string;
        readonly turnId: string;
        readonly requestId: string;
      }
    | {
        readonly kind: 'worker';
        readonly actor: ActorRef;
        /** Verified Worker hand-over chain from the frozen AEP; undefined when absent (pre-update). */
        readonly delegatedBy?: DelegatedBy | undefined;
        readonly lineage: SchedulerExecutionLineage;
        /** Set by Core alone, for a call that a person approved and whose Turn can be over. */
        readonly turnMayBeOver?: boolean;
        /** Only the captured Worker call can provide or request a decision on its raising Turn. */
        readonly reviewAction?:
          | ((proposal: {
              digest: string;
              required: boolean;
              /** Check authority and prior consent without opening a new request. */
              loginRequired?: true;
              words: { title: string; description: string };
            }) => Promise<string | undefined>)
          | undefined;
        readonly requestId: string;
        /** Exact connector version/binding pins frozen in the Worker's accepted Turn package (`Design §11`). */
        readonly workerConnectorPins?:
          | readonly {
              readonly scope:
                | { readonly kind: 'server' }
                | { readonly kind: 'workspace'; readonly workspaceId: string };
              readonly entryId: string;
              readonly version: string;
              readonly bindingRevision: number;
            }[]
          | undefined;
        readonly bindings: Readonly<
          Partial<Record<'workspaceId' | 'threadId' | 'turnId' | 'requestId', string>>
        >;
      }
  );

/** Scope admission keeps candidate sets distinct from a selected Workspace. */
export type AdmittedOperationScope =
  | { readonly kind: 'server' | 'user' }
  | { readonly kind: 'workspace'; readonly workspaceId: string }
  | { readonly kind: 'authorized-workspace-set'; readonly workspaceIds: readonly string[] };
/** What asks for an approval. A changed Policy makes another requirement, also when it changed back. */
export interface ApprovalRequirement {
  /** How many Policy writes were recorded. The loaded rules can still be older than the last one. */
  readonly policyWrites: number;
  /** The exact conditions that apply. A condition that changed has another digest. */
  readonly conditions: readonly { readonly id: string; readonly digest: string }[];
}
/** Internal admission result, never a caller-supplied authorization token. */
export type AdmittedOperationContext = Exclude<
  OperationInvocationContext,
  { kind: 'bootstrap' }
> & {
  readonly actorRef: ActorRef;
  /** Evidence of who handed on the work for non-User actors; grants nothing. */
  readonly delegatedBy?: DelegatedBy | undefined;
  /** On whose authority storage reads and writes of this call run. Pass it on; never build another. */
  readonly caller: StorageCaller;
  /** Single owner classifying whether this call is model-driven (`modelRoleOf`), or null for non-model callers. */
  readonly modelRole: 'coordinator' | 'worker' | 'other' | null;
  /** Verified request authentication for owner Audit, without credential material. */
  readonly authentication?: AuditEvent['authentication'];
  /**
   * What people decided must be approved before this Action runs, as Policy says at the last check.
   * It is absent when nothing asks for an approval.
   */
  readonly approvalRequirement?: ApprovalRequirement | undefined;
  /** Supplied by admission only, never by the operation or its input. */
  readonly actionCaller?: ActionAuthorityCaller;
  /** Supplied only by the Action owner after checking the public or Worker capture. */
  readonly actionAudit?: {
    readonly summary: string;
    readonly threadId: string | null;
    readonly turnId: string | null;
    readonly commandRequestId?: string;
    readonly onWriteRecorded?: (() => void) | undefined;
  };
  readonly checkAction?: (
    input: Omit<EvaluateActionAuthorityInput, 'caller' | 'now'>
  ) => Promise<ActionAuthorityDecision>;
  /** For a read that shows Actions: whether the caller may read them, as of the last check. */
  readonly mayReadActions?: boolean | undefined;
  /** For a read that shows Actions: whether the caller may call them, as of the last check. */
  readonly mayCallActions?: boolean | undefined;
  /** The current App and member decision for discovery, refreshed together with the caller. */
  readonly appActionDecision?: (
    key: Extract<OperationInput<'action.call'>['key'], { origin: 'app' }>
  ) => 'allow' | 'ask' | 'deny';
  /** Project discovery results while the fresh authority and Policy snapshots are both live. */
  readonly recheckActionDiscovery?: <T>(
    project: (current: AdmittedOperationContext) => T
  ) => Promise<T>;
  /** Trusted invocation rechecks the same bound entry after awaited Policy work, never model input. */
  readonly recheckAdmission?: () => Promise<void>;
  /** Re-evaluates the bound User policy synchronously against the current authority snapshot. */
  readonly isCurrentUserAuthorized?: () => boolean;
  /** Supplied only by config-scope admission for `config.*` handlers without a second rule. */
  readonly configAuthority?: AdmittedConfigAuthority | undefined;
  readonly scope: AdmittedOperationScope;
  readonly resolvedLineage?: {
    readonly workspaceId: string;
    readonly threadId?: string;
    readonly ownerUserId?: string;
  };
};
/** Exact operation signatures preserve the concrete family key join. */
export type OperationImplementations = {
  [K in JsonOperationId]: (
    input: OperationInput<K>,
    context: (typeof OPERATION_DEFINITIONS)[K]['credentials'] extends readonly ['bootstrap-secret']
      ? Extract<OperationInvocationContext, { kind: 'bootstrap' }>
      : AdmittedOperationContext
  ) => OperationOutput<K> | Promise<OperationOutput<K>>;
};
/** Family signatures are selected only from the browser-safe table's exact keys. */
export type FamilyImplementations<T> = Pick<
  OperationImplementations,
  Extract<keyof T, JsonOperationId>
>;
/**
 * Ends a read of several Workspaces. It asks admission once more and tells which of them the caller
 * may still read. What was found in another one is not told.
 */
export async function stillReadableWorkspaces(
  context: AdmittedOperationContext
): Promise<ReadonlySet<string>> {
  await context.recheckAdmission?.();
  const { scope } = context;
  return new Set(scope.kind === 'authorized-workspace-set' ? scope.workspaceIds : []);
}
/** The running work that makes this call, or null when a person or an integration makes it. */
export function callingWork(
  context: AdmittedOperationContext
): { readonly threadId: string; readonly turnId?: string } | null {
  if (context.kind === 'worker') return context.lineage;
  return context.kind === 'coordinator' ? context : (context.queryContext ?? null);
}
/** Requires a human-authenticated entry where the family has no worker projection. */
export function publicOperationActor(context: OperationInvocationContext): Actor {
  if (context.kind === 'worker' || context.kind === 'bootstrap')
    throw new OperationError('workspace_access_denied', 'Workspace access denied.', 403);
  return context.actor;
}

/** Release-authored server-only definition; it has no public or Worker projection. */
export interface InternalOperationDefinition {
  readonly binding: 'internal';
  readonly entryScope: 'conversation.submit';
  readonly description: string;
  readonly inputSchema: z.ZodObject;
  readonly outputSchema: z.ZodType;
  readonly policyOperation: 'workspace.read';
  readonly mutating: false;
}

/** Real command admission retained by one private Assistant binding, never model arguments. */
export interface AssistantOperationInvocationContext {
  readonly kind: 'assistant-command';
  readonly actor: Actor;
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly entryScope: 'conversation.submit';
  readonly requestId: string;
  readonly signal: AbortSignal;
}
