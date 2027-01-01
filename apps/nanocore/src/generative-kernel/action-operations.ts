import type {
  ACTION_OPERATION_DEFINITIONS,
  OperationInput,
  OperationOutput,
} from '@openkit/app-api-schemas';
import { reviewConnectorProposal } from '../catalog/connector-review.js';
import type { AdmittedOperationContext, FamilyImplementations } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import {
  type ActionCalls,
  actionNotFound,
  asUnknownAction,
  describeNamedAction,
} from './action-calls.js';
import { decideAction, projectActionDecisionForSurface } from './action-decision.js';
import { describeAction } from './action-descriptions.js';
import { currentLightAppActions, lightAppAccess } from './commands.js';
import {
  externalTarget,
  findPinnedConnectorAction,
  findPinnedMcpAction,
  listExternalActionSummaries,
  type ResolvedExternalAction,
} from './external-actions.js';

function effectAllowed(context: AdmittedOperationContext, effect: 'read' | 'write'): boolean {
  return effect === 'read' ? context.mayReadActions === true : context.mayCallActions === true;
}

function visibleApp(context: AdmittedOperationContext, key: OperationInput<'action.call'>['key']) {
  if (!context.mayCallActions || key.origin !== 'app') return 'deny';
  return context.appActionDecision?.(key) ?? 'deny';
}

function summaryMatchesTerm(
  summary: OperationOutput<'action.search'>['items'][number],
  term: string
): boolean {
  if (!term) return true;
  const haystacks =
    summary.key.origin === 'mcp'
      ? [summary.key.toolName, summary.key.serverId, summary.purpose]
      : summary.key.origin === 'connector'
        ? [summary.key.actionId, summary.key.entryId, summary.purpose]
        : [summary.key.actionId, summary.purpose];
  return haystacks.some((text) => text.toLowerCase().includes(term));
}

/**
 * Finds, describes and runs the Actions of a Workspace.
 *
 * Every Action is visible only to a caller admitted for its effect now; admission is rechecked
 * after reading so revoked rights cannot disclose newly read Actions.
 */
export function createActionOperations(
  dataRoot: string,
  calls: ActionCalls
): FamilyImplementations<typeof ACTION_OPERATION_DEFINITIONS> {
  async function search(
    { workspaceId, query, limit }: OperationInput<'action.search'>,
    context: AdmittedOperationContext
  ): Promise<OperationOutput<'action.search'>['items']> {
    if (!context.mayReadActions && !context.mayCallActions) return [];
    const term = query.trim().toLowerCase();
    const collected: OperationOutput<'action.search'>['items'] = [];

    if (context.mayCallActions) {
      for await (const actions of currentLightAppActions(
        lightAppAccess(dataRoot, workspaceId, context)
      )) {
        for (const action of actions) {
          const description = describeAction(action);
          if (!description || visibleApp(context, description.key) === 'deny') continue;
          const { input: _input, output: _output, ...summary } = description;
          if (!summaryMatchesTerm(summary, term)) continue;
          collected.push(summary);
          if (collected.length >= limit) break;
        }
        if (collected.length >= limit) break;
      }
    }

    if (collected.length < limit) {
      const external = await listExternalActionSummaries(
        calls.externalRuntime,
        workspaceId,
        context
      );
      for (const summary of external) {
        if (!summaryMatchesTerm(summary, term)) continue;
        collected.push(summary);
        if (collected.length >= limit) break;
      }
    }

    if (!context.recheckActionDiscovery) return [];
    return context.recheckActionDiscovery((current) =>
      collected
        .filter((summary) =>
          summary.key.origin === 'app'
            ? visibleApp(current, summary.key) !== 'deny'
            : effectAllowed(current, summary.effect)
        )
        .slice(0, limit)
    );
  }

  async function describeExternal(
    workspaceId: string,
    resolved: ResolvedExternalAction,
    context: AdmittedOperationContext
  ): Promise<OperationOutput<'action.describe'>> {
    const target = externalTarget(workspaceId, resolved, context);
    await decideAction(context, target, 'action.describe');
    const operation = target.effect === 'write' ? 'action.execute' : 'action.read';
    const decision = await decideAction(context, target, operation);
    return {
      ...resolved.description,
      ...(resolved.loginRequired ? { loginRequired: { renewer: null } } : {}),
      ...(target.effect === 'write' || decision.decision === 'ask'
        ? { requiresApproval: decision.decision === 'ask' }
        : {}),
      authority: projectActionDecisionForSurface(operation, decision),
    };
  }

  async function describe(
    input: OperationInput<'action.describe'>,
    context: AdmittedOperationContext
  ): Promise<OperationOutput<'action.describe'>> {
    if (input.key.origin === 'app') {
      if (visibleApp(context, input.key) === 'deny') throw actionNotFound();
      const found = await describeNamedAction(dataRoot, input, context).catch(asUnknownAction);
      const decision =
        (await context.recheckActionDiscovery?.((current) => visibleApp(current, input.key))) ??
        'deny';
      if (decision === 'deny') throw actionNotFound();
      return decision === 'ask' ? { ...found, requiresApproval: true } : found;
    }
    if (input.key.origin === 'mcp') {
      if (!context.mayReadActions && !context.mayCallActions) throw actionNotFound();
      const resolved = await findPinnedMcpAction(
        calls.externalRuntime,
        {
          workspaceId: input.workspaceId,
          key: input.key,
          version: input.version,
          bindingRevision: input.bindingRevision,
        },
        context
      );
      if (!resolved || !effectAllowed(context, resolved.tool.effect)) throw actionNotFound();
      await context.recheckAdmission?.();
      if (!effectAllowed(context, resolved.tool.effect)) throw actionNotFound();
      return describeExternal(input.workspaceId, resolved, context);
    }
    if (!context.mayReadActions && !context.mayCallActions) throw actionNotFound();
    const resolved = await findPinnedConnectorAction(
      calls.externalRuntime,
      {
        workspaceId: input.workspaceId,
        key: input.key,
        version: input.version,
        bindingRevision: input.bindingRevision,
      },
      context
    );
    if (!resolved || !effectAllowed(context, resolved.description.effect)) throw actionNotFound();
    await context.recheckAdmission?.();
    if (!effectAllowed(context, resolved.description.effect)) throw actionNotFound();
    return describeExternal(input.workspaceId, resolved, context);
  }

  return {
    'action.connector-check': async (input, context) => {
      if (!context.mayReadActions && !context.mayCallActions) {
        throw new OperationError(
          'forbidden',
          'Caller is not permitted to check Action proposals in this Workspace.',
          403
        );
      }
      try {
        const preview = await reviewConnectorProposal(
          dataRoot,
          context,
          input,
          calls.externalRuntime.vault
        );
        await context.recheckAdmission?.();
        return JSON.parse(JSON.stringify(preview)) as OperationOutput<'action.connector-check'>;
      } catch (error) {
        if (error instanceof OperationError) throw error;
        throw new OperationError(
          'validation_failed',
          error instanceof Error ? error.message : 'Invalid connector proposal.',
          400,
          { cause: error }
        );
      }
    },
    'action.search': async (input, context) => ({
      items: await search(input, context),
    }),
    'action.describe': async (input, context) => await describe(input, context),
    'action.read': calls.read,
    'action.call': calls.call,
  };
}
