import type {
  JsonOperationId,
  OPERATION_DEFINITIONS,
  OperationInput,
  OperationOutput,
} from '@openkit/app-api-schemas';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import type { ActorRef, AuditEvent } from '@openkit/protocol';
import type { z } from 'zod';
import type { Actor } from './auth/identity.js';
import { OperationError } from './operation-error.js';
import type { SchedulerExecutionLineage } from './scheduler-records.js';
import type { StorageCaller } from './storage/storage-caller.js';

/** Exact native predecessor correlation, never old Login permission or a refresh selector. */
export interface HarnessLoginReplacement {
  readonly context: import('./runtime/harness-login-authority.js').HarnessLoginContext;
  readonly nativeResume: import('./runtime/worker-governance-backend.js').WorkerGovernanceNativeResume;
  readonly previousReceiptId: string;
  /** Complete canonical departure history frozen before governed access. */
  readonly clearedLogin: import('./storage/native-thread-login.js').NativeThreadLogin;
}

/** Request-local facts supplied only by trusted entry assembly. */
export interface OperationRequestFacts {
  /** From the verified Channel entry only, never from operation input. */
  readonly channelProof?: import('./channels/discord-storage.js').ChannelProof | undefined;
  /** Trusted transport currentness repeated around admission waits; never operation JSON. */
  readonly recheckEntry?: () => void | Promise<void>;
  /** Exact previous access delivery selected by the private Login handler, never operation JSON. */
  readonly harnessLoginRefresh?: Readonly<{
    previousReceiptId: string;
    receiptId: string;
    context: import('./runtime/harness-login-authority.js').HarnessLoginContext;
  }>;
  /** Authenticated fresh B's actual A resume/receipt, never operation JSON or same-family refresh. */
  readonly harnessLoginReplacement?: HarnessLoginReplacement;
  /** Original selection observation from the exact live Worker, never operation JSON or permission. */
  readonly harnessLoginPreferenceSkip?: import('./runtime/harness-login-selection.js').HarnessLoginPreferenceSkip;
  /** Existing querying lineage supplied by internal assembly, never an operation payload. */
  readonly queryContext?: { readonly threadId: string; readonly turnId?: string };

  /** Server-validated public request identity supplied only by the trusted HTTP entry. */
  readonly publicRequestId?: string;
  readonly signal?: AbortSignal;
  readonly delivery?: 'human' | 'model';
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
        readonly lineage: SchedulerExecutionLineage;
        /** The verified Turn can narrow live connector discovery, never authorize it. */
        readonly connectors?: AgentEnvironmentPackage['supply']['connectors'];
        readonly requestId: string;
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
/** Internal admission result, never a caller-supplied authorization token. */
export type AdmittedOperationContext = Exclude<
  OperationInvocationContext,
  { kind: 'bootstrap' }
> & {
  readonly actorRef: ActorRef;
  /** On whose authority storage reads and writes of this call run. Pass it on; never build another. */
  readonly caller: StorageCaller;
  /** Verified request authentication for owner Audit, without credential material. */
  readonly authentication?: AuditEvent['authentication'];
  /** Trusted invocation rechecks the same bound entry after awaited Policy work, never model input. */
  readonly recheckAdmission?: () => Promise<void>;
  /** Re-evaluates the bound User policy synchronously against the current authority snapshot. */
  readonly isCurrentUserAuthorized?: () => boolean;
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

/** Exact-key implementation join for a static private definition table. */
export type InternalOperationImplementations<
  T extends Readonly<Record<string, InternalOperationDefinition>>,
> = {
  readonly [K in keyof T]: (
    input: z.output<T[K]['inputSchema']>,
    context: AssistantOperationInvocationContext
  ) => z.output<T[K]['outputSchema']> | Promise<z.output<T[K]['outputSchema']>>;
};
