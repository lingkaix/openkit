import type { CoreServices } from '../composition/core-module.js';
import type { AssistantTurns } from '../internal-agents/assistant-turn.js';
import {
  type AdmittedOperationContext,
  callingWork,
  type OperationImplementations,
} from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { SERVER_KNOWLEDGE_MAINTENANCE } from '../runtime/knowledge-work-operations.js';
import { getTurnMetadata, serverHistory } from '../runtime/work-history.js';
import { foundRecord } from '../turn-operations.js';
import type {
  MaintainedNotebook,
  MaintainNotebook,
  MaintenanceTask,
} from './knowledge-maintenance.js';
import { SERVER_SCOPE } from './server-knowledge-records.js';
import {
  decideServerProposal,
  keepServerSource,
  proposeMaintainedServerNotebook,
  publishMaintainedServerNotebook,
  readServerMaintenanceEffect,
  readServerNotebookPages,
  readServerNotebookRevision,
  readServerProposal,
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
  | 'turn.server.interrupt';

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
    'knowledge.server.proposal.decide': async (input, context) => {
      if (context.delivery === 'model')
        throw new OperationError(
          'human_review_required',
          'A person must decide this Knowledge Proposal.',
          403
        );
      return decideServerProposal(dataRoot, input, context).catch(mapKnowledgeError);
    },
    'turn.server.interrupt': async ({ turnId }, { caller }) => {
      // Only a Turn of the server is stopped here, and only for somebody who reads it.
      await foundRecord(getTurnMetadata(serverHistory(dataRoot, caller), turnId));
      return { turnId, interrupted: await turns.interrupt(turnId) };
    },
  };
}
