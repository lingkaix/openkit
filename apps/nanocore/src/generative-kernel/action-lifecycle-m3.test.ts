import { describe, expect, it } from 'vitest';
import {
  ACTION_APPROVAL_NAMESPACES,
  actionApprovalIds,
  shouldEndActionApprovalOnTurnEnd,
} from '../history/action-approval-operations.js';
import {
  OPENKIT_GENERATIVE_MCP_ID,
  toolCallNeedsRunningTurn,
} from '../runtime/built-in-tool-servers.js';
import { OPENKIT_GENERATIVE_TOOLS } from '../runtime/openkit-generative-supply.js';
import { connectorActionApprovalWords } from './action-calls.js';
import {
  buildActionAuditLink,
  type M2ActionAuthorityDecision,
  projectActionDecisionForSurface,
} from './action-decision.js';

describe('M3 Action lifecycle helpers and contracts', () => {
  it('assigns disjoint approval IDs across app, mcp, connector, and call vs read operations', () => {
    const base = { workspaceId: 'ws_demo', requestId: 'req_1' };
    const appWrite = actionApprovalIds({ ...base, appId: 'todo-app' });
    const mcpWrite = actionApprovalIds({ ...base, appId: ACTION_APPROVAL_NAMESPACES.mcp });
    const connectorWrite = actionApprovalIds({
      ...base,
      appId: ACTION_APPROVAL_NAMESPACES.connector,
    });
    const connectorRead = actionApprovalIds({
      ...base,
      appId: ACTION_APPROVAL_NAMESPACES.connector,
      operation: 'action.read',
    });

    expect(ACTION_APPROVAL_NAMESPACES).toEqual({
      mcp: 'origin:mcp',
      connector: 'origin:connector',
    });
    const allApprovals = new Set([
      appWrite.approvalId,
      mcpWrite.approvalId,
      connectorWrite.approvalId,
      connectorRead.approvalId,
    ]);
    expect(allApprovals.size).toBe(4);
    expect(appWrite).toEqual(
      actionApprovalIds({ ...base, appId: 'todo-app', operation: 'action.call' })
    );
  });

  it('applies Open rules 1 and 5 for Turn-end disposition of Worker Action approvals', () => {
    // Open rule 1: unanswered Worker read ends on ANY Turn end.
    expect(
      shouldEndActionApprovalOnTurnEnd({
        operation: 'action.read',
        requesterKind: 'worker',
        turnOutcome: 'completed',
      })
    ).toBe(true);
    expect(
      shouldEndActionApprovalOnTurnEnd({
        operation: 'action.read',
        requesterKind: 'worker',
        turnOutcome: 'failed',
      })
    ).toBe(true);
    expect(
      shouldEndActionApprovalOnTurnEnd({
        operation: 'action.read',
        requesterKind: 'worker',
        turnOutcome: 'cancelled',
      })
    ).toBe(true);
    expect(toolCallNeedsRunningTurn(OPENKIT_GENERATIVE_MCP_ID, 'action_read')).toBe(true);

    // Open rule 5: pending Worker write survives normal Turn completion, ends on failure/cancel.
    expect(
      shouldEndActionApprovalOnTurnEnd({
        operation: 'action.call',
        requesterKind: 'worker',
        turnOutcome: 'completed',
      })
    ).toBe(false);
    expect(
      shouldEndActionApprovalOnTurnEnd({
        operation: 'action.call',
        requesterKind: 'worker',
        turnOutcome: 'failed',
      })
    ).toBe(true);
    expect(
      shouldEndActionApprovalOnTurnEnd({
        operation: 'action.call',
        requesterKind: 'worker',
        turnOutcome: 'cancelled',
      })
    ).toBe(true);
    expect(toolCallNeedsRunningTurn(OPENKIT_GENERATIVE_MCP_ID, 'action_call')).toBe(false);

    // Person-initiated approvals are unaffected by Worker Turn end.
    expect(
      shouldEndActionApprovalOnTurnEnd({
        operation: 'action.read',
        requesterKind: 'person',
        turnOutcome: 'cancelled',
      })
    ).toBe(false);
  });

  it('exposes all four Action tools in the built-in generative catalog and formats connector approval wording', () => {
    const names = new Set(OPENKIT_GENERATIVE_TOOLS.map((tool) => tool.name));
    expect(names.has('action_search')).toBe(true);
    expect(names.has('action_describe')).toBe(true);
    expect(names.has('action_read')).toBe(true);
    expect(names.has('action_call')).toBe(true);
    expect(names.has('action_connector-check')).toBe(true);

    const writeWords = connectorActionApprovalWords({
      entryId: 'issue-tracker',
      actionId: 'create_ticket',
      purpose: 'Create a ticket in the tracker.',
      endpoint: 'https://api.example.test',
      accountId: 'team-bot',
    });
    expect(writeWords.title).toContain('create_ticket');
    expect(writeWords.title).toContain('issue-tracker');
    expect(writeWords.description).toContain('https://api.example.test');
    expect(writeWords.description).toContain('team-bot');
    expect(writeWords.description).toContain('cannot undo');

    const readWords = connectorActionApprovalWords({
      entryId: 'issue-tracker',
      actionId: 'list_tickets',
      purpose: 'List open tickets.',
      effect: 'read',
    });
    expect(readWords.title).toContain('Read');
    expect(readWords.description).not.toContain('cannot undo');
  });

  it('projects M2 ActionAuthorityDecision for Line P without inventing a second evaluator', () => {
    const baseDecision: M2ActionAuthorityDecision = {
      decision: 'allow',
      reasons: [{ code: 'scoped_write_exception', message: 'Matched scoped write exception.' }],
      requiredApprover: null,
      decisionEvidence: {
        decisionId: 'dec_123',
        policyWrites: 7,
        statementIds: ['pol_write_exc_1'],
        exceptionStatementId: 'pol_write_exc_1',
      },
      invalidatingFacts: {
        principalId: 'usr_owner',
        starterUserId: 'usr_owner',
        workspaceId: 'ws_demo',
        actionKey: {
          origin: 'connector',
          scope: { kind: 'server' },
          entryId: 'issue-tracker',
          actionId: 'create_ticket',
        },
        version: `sha256:${'a'.repeat(64)}`,
        bindingRevision: 2,
        endpoint: 'https://api.example.test',
        accountId: 'team-bot',
        credentialVersions: [{ grantId: 'gr_1', field: 'api_token', secretVersion: 3 }],
        policyWrites: 7,
      },
    };

    const allowedWrite = projectActionDecisionForSurface('action.execute', baseDecision);
    expect(allowedWrite.operation).toBe('write');
    expect(allowedWrite.decision).toBe('allow');
    expect(allowedWrite.exceptionApplied).toBe(true);
    expect(allowedWrite.unknownReason).toBeNull();

    const unknownDecision = projectActionDecisionForSurface('action.read', {
      ...baseDecision,
      decision: 'unknown',
      reasons: [{ code: 'policy_unavailable', message: 'Policy state could not be loaded.' }],
      unknownReason: 'policy_store_unavailable',
    });
    expect(unknownDecision.operation).toBe('read');
    expect(unknownDecision.decision).toBe('unknown');
    expect(unknownDecision.exceptionApplied).toBe(false);
    expect(unknownDecision.unknownReason).toBe('policy_store_unavailable');

    const link = buildActionAuditLink({
      requestId: 'req_42',
      capabilityCallId: 'cap_42',
      approvalRequestId: 'ap_42',
      actor: { kind: 'user', id: 'usr_owner' },
      representedPerson: 'usr_owner',
      decider: { kind: 'user', id: 'usr_owner' },
      safeTarget: {
        origin: 'connector',
        sourceId: 'issue-tracker',
        actionId: 'create_ticket',
        endpointOrigin: 'https://api.example.test',
        accountId: 'team-bot',
        targetKeys: ['project', 'title'],
      },
      version: `sha256:${'a'.repeat(64)}`,
      bindingRevision: 2,
      effect: 'write',
      state: 'completed',
      reason: null,
      auditEventIds: ['aud_1', 'aud_2'],
    });
    expect(link.safeTarget.targetKeys).toEqual(['project', 'title']);
    expect(link.auditEventIds).toEqual(['aud_1', 'aud_2']);
  });
});
