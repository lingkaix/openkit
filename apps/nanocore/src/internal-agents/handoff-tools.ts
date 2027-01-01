import { OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { type AssistantHandoff, AssistantHandoffSchema } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { wordsOf } from '../history/assistant-handoff.js';
import type { ProposedHandoff } from '../history/assistant-handoff-operations.js';
import { redactInternalAgentText } from '../lib/redaction.js';
import { OperationError } from '../operation-error.js';
import type { AgentTool } from './internal-agent-loop.js';
import { failed } from './operation-tool.js';

const [Task, Goal] = AssistantHandoffSchema.options;
const input = {
  'task.start': Task.omit({ kind: true }).partial({ targetWorkspaceId: true }),
  // The question shows the intent exactly as the Goal will have it, so both read it the same way.
  'goal.create': Goal.omit({ kind: true })
    .partial({ targetWorkspaceId: true })
    .extend({ intent: OPERATION_DEFINITIONS['goal.create'].inputSchema.shape.intent }),
} as const;

const describe = (work: string) =>
  `Propose ${work} for a person to confirm. No work starts until the person confirms exactly this payload. The person and the receiving Workspace see its whole text, so write everything that the work needs and nothing private. Without targetWorkspaceId, this Workspace receives it.`;

/**
 * The Tools with which the Assistant proposes work. They start nothing.
 *
 * @param admit Throws when the person cannot start this work now. Returns the name of its Workspace.
 */
export function createHandoffTools(
  workspaceId: string,
  admit: (handoff: AssistantHandoff, signal: AbortSignal) => Promise<string>
) {
  let proposal: ProposedHandoff | null = null;
  let checking = false;
  const receiverOf = (given: { readonly targetWorkspaceId?: string | undefined }) =>
    given.targetWorkspaceId ?? workspaceId;

  const tool = <TName extends keyof typeof input>(
    name: TName,
    description: string,
    handoffOf: (value: (typeof input)[TName]['_output']) => AssistantHandoff
  ): AgentTool => {
    const schema = input[name];
    return {
      name,
      description,
      input: schema,
      async execute(value, { signal }) {
        signal.throwIfAborted();
        if (proposal || checking)
          return failed({
            code: 'handoff_already_proposed',
            message: 'One answer can propose one piece of work. The first proposal stands.',
          });
        const handoff = handoffOf(value as (typeof input)[TName]['_output']);
        if (!wordsOf(handoff).trim())
          return failed({
            code: 'invalid_tool_input',
            message: `Field "${name === 'task.start' ? 'input' : 'intent'}" must contain non-whitespace text.`,
          });
        if (redactInternalAgentText(wordsOf(handoff)) !== wordsOf(handoff))
          return failed({
            code: 'handoff_holds_credential',
            message: 'The work holds something like a credential, which a Workspace may not see.',
          });
        checking = true;
        try {
          proposal = { handoff, workspaceName: await admit(handoff, signal) };
        } catch (error) {
          signal.throwIfAborted();
          logRedactedErrorCause('assistant_handoff_not_proposed', error);
          return error instanceof OperationError
            ? failed({ code: error.code, message: error.message })
            : failed({ code: 'tool_unavailable' });
        } finally {
          checking = false;
        }
        const text = JSON.stringify({ code: 'handoff_confirmation_required', handoff });
        return { isError: false, content: [{ type: 'text', text }] };
      },
    };
  };

  return {
    tools: [
      tool('task.start', describe('one bounded Task for a Worker'), (data) => ({
        ...data,
        kind: 'task',
        targetWorkspaceId: receiverOf(data),
      })),
      tool('goal.create', describe('one continuous Goal with its own Coordinator'), (data) => ({
        ...data,
        kind: 'goal',
        targetWorkspaceId: receiverOf(data),
      })),
    ] as readonly AgentTool[],
    /** What the run has proposed, or null. */
    proposed: (): ProposedHandoff | null => proposal,
  };
}
