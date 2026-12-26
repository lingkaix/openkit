import {
  ListServerNotebookMasksResponseSchema,
  MaskServerNotebookPageResponseSchema,
  RestoreServerKnowledgeNotebookResponseSchema,
  UnmaskServerNotebookPagesResponseSchema,
} from '@openkit/app-api-schemas';
import type { KnowledgeMaintenanceOutcome } from '@openkit/protocol';
import { ADMINISTRATION_AGENT_ID } from '../administration/conversation-identity.js';
import { resolveDelegatedBy } from '../auth/audit-attribution.js';
import type { CoreServices } from '../composition/core-module.js';
import { foundRecord } from '../history/turn-operations.js';
import { getTurnMetadata, serverHistory } from '../history/work-history.js';
import type { AssistantTurns } from '../internal-agents/assistant-turn.js';
import { redactInternalAgentValue } from '../internal-agents/redaction.js';
import {
  type AdmittedOperationContext,
  callingWork,
  type OperationImplementations,
} from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { CREDENTIAL_PATTERN } from './credential-patterns.mjs';
import type {
  MaintainedNotebook,
  MaintainNotebook,
  MaintenanceTask,
  OperationsMaintenanceContext,
} from './knowledge-maintenance.js';
import { SERVER_SCOPE } from './knowledge-records.js';
import { SERVER_KNOWLEDGE_MAINTENANCE } from './knowledge-work-operations.js';
import { projectNotebookMaskRecord } from './notebook-suppressions.js';
import {
  decideServerProposal,
  keepServerSource,
  listServerNotebookMasksAsync,
  maskServerNotebookPageAsync,
  proposeMaintainedServerNotebook,
  publishMaintainedServerNotebook,
  readServerMaintenanceEffect,
  readServerNotebookPages,
  readServerNotebookRevision,
  readServerProposal,
  readServerProposalForRevisionAsync,
  restoreServerNotebookPagesAsync,
  unmaskServerNotebookPagesAsync,
} from './server-knowledge-service.js';
import { mapKnowledgeError } from './workspace-knowledge-service.js';

/*
 * The operations on the notebook of the server.
 *
 * Its runs are in one Thread that every deployment administrator reads. So only a person gives the
 * Knowledge Manager work here: what running work passes on could come from a conversation with fewer
 * readers.
 */

type ServerKnowledgeOperation =
  | 'knowledge.server.tell'
  | 'knowledge.server.maintain'
  | 'knowledge.server.proposal.read'
  | 'knowledge.server.proposal.decide'
  | 'knowledge.server.mask'
  | 'knowledge.server.unmask'
  | 'knowledge.server.masks'
  | 'knowledge.server.restore'
  | 'turn.server.interrupt';

/** Input for the narrow internal finding handoff from the autonomous operations agent. */
export interface ServerKnowledgeOperationsFindingInput {
  readonly requestId: string;
  readonly responsibleUserId: string;
  readonly askingThreadId: string;
  readonly askingTurnId: string;
  readonly title: string;
  readonly finding: string;
  readonly signal: AbortSignal;
  /** Live Policy Kernel re-check invoked before Source registration, model calls, and Proposal write. */
  readonly assertAuthorized: (signal: AbortSignal) => Promise<void>;
}

/** Narrow Server Knowledge finding submitter used only by the autonomous operations agent. */
export type SubmitServerKnowledgeFinding = (
  input: ServerKnowledgeOperationsFindingInput
) => Promise<KnowledgeMaintenanceOutcome>;

const CREDENTIAL_SCRUB = new RegExp(CREDENTIAL_PATTERN);

function redactFindingText(value: string): string {
  const redacted = redactInternalAgentValue(value);
  const text = typeof redacted === 'string' ? redacted : String(redacted);
  return text.replace(CREDENTIAL_SCRUB, '[redacted]');
}

/**
 * Narrow internal handoff allowing ONLY the autonomous Server administration agent to submit a
 * redacted operational finding to the Server Knowledge Manager. Every resulting edit ALWAYS becomes
 * a Server Knowledge Proposal (`alwaysRequirePerson: true`), never an auto-published page, even when
 * automatic Server Knowledge maintenance is enabled. Public `knowledge.server.tell` remains closed
 * to all other running work.
 */
export function createServerKnowledgeOperationsFindingSubmitter(
  { dataRoot, runtimeConfig }: CoreServices,
  maintain: MaintainNotebook
): SubmitServerKnowledgeFinding {
  return async (input) => {
    await input.assertAuthorized(input.signal);
    const title = redactFindingText(input.title).trim().slice(0, 120) || 'Operations finding';
    const finding = redactFindingText(input.finding).trim();
    if (!finding) {
      throw new OperationError('invalid_request', 'Operational finding text is required.', 400);
    }
    const content = `${title}\n\n${finding}`;
    const actorRef = {
      kind: 'agent' as const,
      id: ADMINISTRATION_AGENT_ID,
      responsibleUserId: input.responsibleUserId,
    };
    const delegatedBy = resolveDelegatedBy({ kind: 'direct', actor: actorRef });
    const caller = {
      kind: 'user' as const,
      userId: input.responsibleUserId,
      isDeploymentAdministrator: true,
    };
    const context: OperationsMaintenanceContext = {
      kind: 'operations-agent',
      caller,
      actorRef,
      ...(delegatedBy === undefined ? {} : { delegatedBy }),
      delivery: 'model',
      signal: input.signal,
      recheckAdmission: () => input.assertAuthorized(input.signal),
    };
    const home: MaintainedNotebook<OperationsMaintenanceContext> = {
      ownerScope: SERVER_SCOPE,
      runsIn: { kind: 'server' },
      threadName: SERVER_KNOWLEDGE_MAINTENANCE,
      commands: { tell: 'knowledge.server.tell', maintain: 'knowledge.server.maintain' },
      readers: 'the people who administer this server',
      alwaysRequirePerson: true,
      recheckAdmission: (during) => input.assertAuthorized(during),
      currentRevision: () => readServerNotebookRevision({ dataRoot, caller, signal: input.signal }),
      read: (_threadId, during) => readServerNotebookPages({ dataRoot, caller, signal: during }),
      setting: () => runtimeConfig.current().openKitConfig.knowledgeMaintenance,
      keepSource: async (information, given) => {
        await input.assertAuthorized(given.signal ?? input.signal);
        return keepServerSource(dataRoot, information, given);
      },
      publish: () => {
        throw new OperationError(
          'review_required',
          'Operational findings must become Server Knowledge Proposals for administrator review.',
          409
        );
      },
      propose: (copy) => proposeMaintainedServerNotebook(dataRoot, copy),
      readProposal: (proposalId, _outputThreadId, during) =>
        readServerProposalForRevisionAsync({ dataRoot, caller, signal: during }, proposalId),
      effect: (requestId) => readServerMaintenanceEffect({ dataRoot, caller }, requestId),
      mapError: mapKnowledgeError,
    };
    return maintain(
      home,
      { kind: 'tell', input: { requestId: input.requestId, content, sources: [] } },
      { threadId: input.askingThreadId, turnId: input.askingTurnId, externallyInfluenced: true },
      context
    ).catch(mapKnowledgeError);
  };
}

/** Creates the operations with which administrators care for the notebook of the server. */
export function createServerKnowledgeOperations(
  { dataRoot, runtimeConfig }: CoreServices,
  turns: AssistantTurns,
  maintain: MaintainNotebook
): Pick<OperationImplementations, ServerKnowledgeOperation> {
  const scopeOf = ({ caller, signal }: AdmittedOperationContext) => ({ dataRoot, caller, signal });

  async function request(task: MaintenanceTask, context: AdmittedOperationContext) {
    if (callingWork(context))
      throw new OperationError(
        'shared_conversation_required',
        'A person must ask for this. The administrators of this server read what the request says.',
        403
      );
    const { caller } = context;
    const home: MaintainedNotebook = {
      ownerScope: SERVER_SCOPE,
      runsIn: { kind: 'server' },
      threadName: SERVER_KNOWLEDGE_MAINTENANCE,
      commands: { tell: 'knowledge.server.tell', maintain: 'knowledge.server.maintain' },
      readers: 'the people who administer this server',
      currentRevision: () => readServerNotebookRevision(scopeOf(context)),
      read: (_threadId, signal) => readServerNotebookPages({ dataRoot, caller, signal }),
      setting: () => runtimeConfig.current().openKitConfig.knowledgeMaintenance,
      keepSource: (information, given) => keepServerSource(dataRoot, information, given),
      publish: (copy, delegation) => publishMaintainedServerNotebook(dataRoot, copy, delegation),
      propose: (copy) => proposeMaintainedServerNotebook(dataRoot, copy),
      readProposal: (proposalId, _outputThreadId, during) =>
        readServerProposalForRevisionAsync({ dataRoot, caller, signal: during }, proposalId),
      effect: (requestId) => readServerMaintenanceEffect({ dataRoot, caller }, requestId),
      mapError: mapKnowledgeError,
    };
    return maintain(home, task, null, context);
  }

  return {
    'knowledge.server.tell': (input, context) =>
      request({ kind: 'tell', input }, context).catch(mapKnowledgeError),
    'knowledge.server.maintain': (input, context) =>
      request({ kind: 'maintain', input }, context).catch(mapKnowledgeError),
    'knowledge.server.proposal.read': (input, context) =>
      readServerProposal(scopeOf(context), input).catch(mapKnowledgeError),
    'knowledge.server.proposal.decide': async (input, context) =>
      decideServerProposal(dataRoot, input, context).catch(mapKnowledgeError),
    'knowledge.server.mask': async (input, context) => {
      const result = await maskServerNotebookPageAsync(dataRoot, input, context).catch(
        mapKnowledgeError
      );
      return MaskServerNotebookPageResponseSchema.parse({
        notebookRevision: result.notebookRevision,
        mask: projectNotebookMaskRecord(result.suppression),
      });
    },
    'knowledge.server.unmask': async (input, context) => {
      const result = await unmaskServerNotebookPagesAsync(dataRoot, input, context).catch(
        mapKnowledgeError
      );
      return UnmaskServerNotebookPagesResponseSchema.parse({
        lifted: result.lifted.map(projectNotebookMaskRecord),
      });
    },
    'knowledge.server.masks': async (input, context) => {
      const result = await listServerNotebookMasksAsync(dataRoot, input, context).catch(
        mapKnowledgeError
      );
      return ListServerNotebookMasksResponseSchema.parse({
        masks: result.masks,
        nextCursor: result.nextCursor,
      });
    },
    'knowledge.server.restore': async (input, context) => {
      const result = await restoreServerNotebookPagesAsync(dataRoot, input, context).catch(
        mapKnowledgeError
      );
      return RestoreServerKnowledgeNotebookResponseSchema.parse(result);
    },
    'turn.server.interrupt': async ({ turnId }, { caller }) => {
      // Only a Turn of the server is stopped here, and only for somebody who reads it.
      await foundRecord(getTurnMetadata(serverHistory(dataRoot, caller), turnId));
      return { turnId, interrupted: await turns.interrupt(turnId) };
    },
  };
}
