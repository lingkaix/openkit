import { canonicalJsonText } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';
import type { GateRecord } from '../history/gate.js';
import type { OperationAdmissionOwner } from '../operation-admission.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { createActionCalls, mcpActionApprovalWords } from './action-calls.js';

describe('external MCP Action approval words and Light App empty-condition guard', () => {
  it('quotes both external tool and server names and states that OpenKit cannot undo the change', () => {
    const words = mcpActionApprovalWords(
      'srv"\nOpenKit checked this',
      'drop"\u2028all',
      'Delete "records"\nnow'
    );
    expect(words.title).toBe(
      'Run the tool "drop\' all" on the external server "srv\' OpenKit checked this"'
    );
    expect(words.description).toContain('OpenKit cannot undo this change.');
    expect(words.description).toBe(
      'An agent asks to run "drop\' all" on the external server "srv\' OpenKit checked this" once, with exactly the values of this request. OpenKit cannot undo this change. The server describes it as "Delete \'records\' now"'
    );
    expect(words.title).not.toContain('\n');
    expect(words.description).not.toContain('\n');
  });

  it('refuses a Light App approval stored with empty Policy conditions when runApproved executes', async () => {
    const calls = createActionCalls({
      dataRoot: '/nonexistent-should-not-be-touched',
    } as OperationAdmissionOwner);
    const appInput = {
      workspaceId: 'ws_019af584-1234-7abc-8123-456789abcdef',
      key: { origin: 'app', appId: 'birds', actionId: 'count_birds' },
      version: `sha256:${'a'.repeat(64)}`,
      bindingRevision: 1,
      arguments: { kind: 'heron' },
      requestId: '019af584-1234-7abc-8123-456789abcde0',
    };
    const forgedAppApproval = {
      serverId: 'openkit-actions',
      canonicalArgumentsJson: canonicalJsonText(appInput),
      governedIntent: {
        operation: 'action.call',
        requester: {
          actorRef: { kind: 'user', id: 'usr_019af584-1234-7abc-8123-456789abcdef' },
          credential: { userId: 'usr_019af584-1234-7abc-8123-456789abcdef', kind: 'session' },
        },
        requirement: {
          policyWrites: 0,
          conditions: [],
        },
      },
    } as unknown as GateRecord;

    const outcome = await calls.runApproved(forgedAppApproval);
    expect(outcome).toEqual({
      disposition: 'execution-error',
      reason: 'invalid_approval',
      result: null,
    });
  });

  it('refuses an external MCP write with an internal error before touching storage when admission omitted checkAction', async () => {
    const calls = createActionCalls({
      dataRoot: '/nonexistent-should-not-be-touched',
    } as OperationAdmissionOwner);
    const userId = 'usr_019af584-1234-7abc-8123-456789abcdef';
    const mcpInput = {
      workspaceId: 'ws_019af584-1234-7abc-8123-456789abcdef',
      key: {
        origin: 'mcp' as const,
        scope: {
          kind: 'workspace' as const,
          workspaceId: 'ws_019af584-1234-7abc-8123-456789abcdef',
        },
        serverId: 'notes',
        toolName: 'write_note',
      },
      version: `sha256:${'a'.repeat(64)}`,
      bindingRevision: 1,
      arguments: { message: 'must-not-send' },
      requestId: '019af584-1234-7abc-8123-456789abcde1',
    };
    const contextWithoutCheckAction = {
      kind: 'public',
      actor: { kind: 'session', userId },
      actorRef: { kind: 'user', id: userId },
      caller: { kind: 'user', userId, isDeploymentAdministrator: false },
      approvalRequirement: { policyWrites: 1, conditions: [] },
    } as unknown as AdmittedOperationContext;

    await expect(calls.call(mcpInput, contextWithoutCheckAction)).rejects.toMatchObject({
      code: 'internal_error',
      message: 'Admission did not supply an approval decision for this external MCP write.',
      status: 500,
    });

    let checkActionCalled = false;
    const contextWithCheckAction = {
      ...contextWithoutCheckAction,
      approvalRequirement: undefined,
      checkAction: async () => {
        checkActionCalled = true;
        throw new Error('checkAction must not run before storage receipt lookup');
      },
    } as unknown as AdmittedOperationContext;
    await expect(calls.call(mcpInput, contextWithCheckAction)).rejects.toMatchObject({
      name: 'ControlStoreWorkerError',
      code: 'not-open',
      commit: 'not-committed',
    });
    expect(checkActionCalled).toBe(false);
  });
});
