import { canonicalIdentifierName, deriveEntityId } from '@openkit/protocol';
import {
  finishCapabilityCallOffMain,
  recordUsageOffMain,
  startCapabilityCallOffMain,
  writeGatewayRouteLineageOffMain,
} from '../capability/gateway-storage.js';
import type {
  CapabilityAuditLineage,
  CapabilityCallAdmissionProof,
  ServerGatewayCallContext,
  ServerGatewayCallLedgerHandle,
  StartedCapabilityCall,
} from '../capability/usage-ledger.js';
import { OperationError } from '../operation-error-core.js';
import type { PreparedControlPermissionDecision } from '../policy/permission-decisions.js';

/** Minimal structural binding for Server-scoped LLM Gateway calls off Main. */
export interface ServerWorkCommandBinding {
  readonly dataRoot: string;
  readonly deploymentId?: string | undefined;
  readonly withProducer?: (<T>(run: () => Promise<T>) => Promise<T>) | undefined;
}

export type ServerGatewayCallLedger = ServerGatewayCallLedgerHandle;

/** Closed refusal used when Server work storage is unavailable. */
export function serverWorkUnavailable(): OperationError {
  return new OperationError('server_work_unavailable', 'Server work storage is unavailable.', 503);
}

/** Lets streaming headers escape while the original producer still owns terminal publication. */
export async function withServerGatewayResponseProducer(
  binding: Pick<ServerWorkCommandBinding, 'withProducer'> | undefined,
  respond: (retain?: (terminal: Promise<void>) => void) => Promise<Response>
): Promise<Response> {
  if (!binding?.withProducer) return respond();
  let resolveResponse!: (value: Response | PromiseLike<Response>) => void;
  let rejectResponse!: (reason?: unknown) => void;
  const promise = new Promise<Response>((resolve, reject) => {
    resolveResponse = resolve;
    rejectResponse = reject;
  });
  void binding
    .withProducer(async () => {
      let terminal: Promise<void> | undefined;
      const result = await respond((completion) => {
        terminal = completion;
      });
      if (terminal) {
        resolveResponse(result);
        await terminal;
      }
      return result;
    })
    .then(resolveResponse, rejectResponse);
  return promise;
}

/** Opens the original Server Call off Main through the Core capability ledger. */
export async function openServerGatewayCall(
  binding: ServerWorkCommandBinding | undefined,
  input: {
    readonly context: ServerGatewayCallContext;
    readonly logicalModelId: string;
    readonly credentialRef?: string | null | undefined;
    readonly decision?: PreparedControlPermissionDecision | undefined;
    readonly admissionProof?: CapabilityCallAdmissionProof | undefined;
    readonly requireAdmissionProof?: boolean | undefined;
    readonly systemPromptDigest?: string | undefined;
    readonly auditLineage?: CapabilityAuditLineage | undefined;
    readonly assertAuthority?: (() => void | Promise<void>) | undefined;
  }
): Promise<ServerGatewayCallLedger> {
  const { context } = input;
  const actor = context.authorityActor;
  if (
    !actor ||
    !binding?.dataRoot ||
    !context.requestId ||
    (context.family === 'llm' && context.capabilityId === 'llm.decision')
  ) {
    throw serverWorkUnavailable();
  }
  await input.assertAuthority?.();
  const occurrence = canonicalIdentifierName([
    actor,
    context.family,
    context.operation,
    context.requestId,
  ]);
  const callId = deriveEntityId('cap', [binding.deploymentId ?? 'server', occurrence]);
  const owner = { scope: 'core' as const, dataRoot: binding.dataRoot };
  const started = (await startCapabilityCallOffMain(owner, {
    callId,
    context,
    ...(input.decision !== undefined ? { decision: input.decision } : {}),
    ...(input.admissionProof !== undefined ? { admissionProof: input.admissionProof } : {}),
    ...(input.requireAdmissionProof !== undefined
      ? { requireAdmissionProof: input.requireAdmissionProof }
      : {}),
    ...(input.auditLineage ? { auditLineage: input.auditLineage } : {}),
    ...(input.systemPromptDigest ? { systemPromptDigest: input.systemPromptDigest } : {}),
  })) as StartedCapabilityCall<ServerGatewayCallContext>;
  let claimed = false;

  return {
    call: started,
    async claimContact() {
      if (claimed) throw serverWorkUnavailable();
      await input.assertAuthority?.();
      claimed = true;
    },
    async recordUsage({ records, now }) {
      return recordUsageOffMain(owner, {
        call: started,
        records,
        ...(input.auditLineage ? { auditLineage: input.auditLineage } : {}),
        ...(now ? { now: now.toISOString() } : {}),
      });
    },
    async finish({ now, ...finish }) {
      await finishCapabilityCallOffMain(owner, {
        callId: started.id,
        status: finish.status,
        errorCode: finish.errorCode,
        upstreamHttpStatus: finish.upstreamHttpStatus,
        refusedResultBytes: finish.refusedResultBytes,
        deliveredKnowledgeAnswer: finish.deliveredKnowledgeAnswer,
        auditLineage: finish.auditLineage ?? input.auditLineage,
        ...(now ? { now: now.toISOString() } : {}),
      });
    },
    async writeRouteLineage(lineage) {
      return writeGatewayRouteLineageOffMain(owner, {
        callId: started.id,
        logicalModelId: lineage.logicalModelId,
        entry: lineage.entry,
        entryIndex: lineage.entryIndex,
      });
    },
  };
}
