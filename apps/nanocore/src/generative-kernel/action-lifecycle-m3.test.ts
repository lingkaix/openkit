import { describe, expect, it } from 'vitest';
import {
  ACTION_APPROVAL_NAMESPACES,
  actionApprovalIds,
} from '../history/action-approval-operations.js';
import type { ActionAuthorityDecision as M2ActionAuthorityDecision } from '../policy/policy-port.js';
import {
  OPENKIT_GENERATIVE_MCP_ID,
  toolCallNeedsRunningTurn,
} from '../runtime/built-in-tool-servers.js';
import { OPENKIT_GENERATIVE_TOOLS } from '../runtime/openkit-generative-supply.js';
import { connectorActionApprovalWords } from './action-calls.js';
import { buildActionAuditLink, projectActionDecisionForSurface } from './action-decision.js';

function sampleM2Decision(
  overrides: Partial<M2ActionAuthorityDecision> = {}
): M2ActionAuthorityDecision {
  return {
    decision: 'allow',
    reasons: [
      {
        code: 'allowed_by_write_exception',
        statementId: 'allow-exact-write',
        message: 'Matched exact scoped outside-write exception statement.',
      },
    ],
    requiredApprover: null,
    decisionEvidence: {
      policyRevision: 'pol_rev_07',
      policyWrites: 7,
      evaluatedRules: {
        version: 1,
        rules: [],
      } as unknown as M2ActionAuthorityDecision['decisionEvidence']['evaluatedRules'],
      kernelEffect: 'allow',
      matchedExceptionStatementId: 'allow-exact-write',
      matchedConditionIds: [],
      subject: {
        callerKind: 'direct',
        actualActor: { kind: 'user', id: 'usr_owner' },
        responsibleUserId: 'usr_owner',
        originalPersonId: 'usr_owner',
        issuerUserIds: ['usr_issuer_private'],
        credentialKind: 'session',
        sessionId: 'ses_private_secret',
        tokenId: 'tok_private_secret',
        isNonmemberAudience: false,
        isWorker: false,
      },
    },
    invalidatingFacts: {
      workspaceId: 'ws_demo',
      actionOrigin: 'connector',
      sourceId: 'issue-tracker',
      sourceScope: 'server',
      connectionId: 'conn-1',
      connectionRevision: 2,
      actionId: 'create_ticket',
      actionVersion: '2026-12-01',
      effect: 'write',
      operation: 'action.execute',
      policyRevision: 'pol_rev_07',
      policyWrites: 7,
      responsibleUserId: 'usr_owner',
      actualActorId: 'usr_owner',
      credentialId: 'ses_private_secret',
      accountId: 'team-bot',
      credentialVersion: 3,
    },
    approvalRequirement: null,
    unknownReason: null,
    ...overrides,
  };
}

describe('M3 Action lifecycle helpers and M2 joined decision projection', () => {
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

  it('classifies openkit-generative action_read as Turn-bound and action_call as surviving normal completion', () => {
    expect(toolCallNeedsRunningTurn(OPENKIT_GENERATIVE_MCP_ID, 'action_read')).toBe(true);
    expect(toolCallNeedsRunningTurn(OPENKIT_GENERATIVE_MCP_ID, 'action_call')).toBe(false);
  });

  it('exposes all four Action tools in the built-in generative catalog and formats connector approval wording', () => {
    const names = new Set(OPENKIT_GENERATIVE_TOOLS.map((tool) => tool.name));
    expect(names.has('action_search')).toBe(true);
    expect(names.has('action_describe')).toBe(true);
    expect(names.has('action_read')).toBe(true);
    expect(names.has('action_call')).toBe(true);
    expect(names.has('action_connector-check')).toBe(true);

    const writeSource: Parameters<typeof connectorActionApprovalWords>[0] & {
      endpoint: string;
      accountId: string;
    } = {
      entryId: 'issue-tracker',
      actionId: 'create_ticket',
      purpose: 'Create a ticket in the tracker.',
      endpoint: 'https://api.example.test',
      accountId: 'team-bot',
    };
    const writeWords = connectorActionApprovalWords(writeSource);
    expect(writeWords.title).toContain('create_ticket');
    expect(writeWords.title).toContain('issue-tracker');
    expect(writeWords.title).not.toContain(writeSource.endpoint);
    expect(writeWords.title).not.toContain(writeSource.accountId);
    expect(writeWords.description).not.toContain(writeSource.endpoint);
    expect(writeWords.description).not.toContain(writeSource.accountId);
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

  it('projects actual M2 ActionAuthorityDecision for Line P across exact write exception, version mismatch re-ask, denial, and unknown without fabricating fields or leaking private evidence', () => {
    // 1) Exact allowed write exception -> exceptionApplied: true
    const allowedWrite = projectActionDecisionForSurface('action.execute', sampleM2Decision());
    expect(allowedWrite.operation).toBe('write');
    expect(allowedWrite.decision).toBe('allow');
    expect(allowedWrite.exceptionApplied).toBe(true);
    expect(allowedWrite.matchedExceptionStatementId).toBe('allow-exact-write');
    expect(allowedWrite.requiredApprover).toBeNull();
    expect(allowedWrite.defaultOutsideWrite).toBe(false);
    expect(allowedWrite.unknownReason).toBeNull();

    // Verify ZERO fabricated fields (no decisionId) and ZERO private evidence leaked to P.
    const serialized = JSON.stringify(allowedWrite);
    expect('decisionId' in allowedWrite).toBe(false);
    expect('subject' in allowedWrite).toBe(false);
    expect('evaluatedRules' in allowedWrite).toBe(false);
    expect('credentialId' in allowedWrite.invalidatingFacts).toBe(false);
    expect(serialized).not.toContain('ses_private_secret');
    expect(serialized).not.toContain('tok_private_secret');
    expect(serialized).not.toContain('usr_issuer_private');

    // 2) Changed actionVersion -> M2 asks again with object requiredApprover & defaultOutsideWrite: true
    const versionMismatchAsk = projectActionDecisionForSurface(
      'action.execute',
      sampleM2Decision({
        decision: 'ask',
        reasons: [
          {
            code: 'approval_required_default_outside_write',
            message: 'Outside writes require explicit human confirmation by default.',
          },
        ],
        requiredApprover: {
          kind: 'responsible-person-or-admin',
          responsibleUserId: 'usr_owner',
        },
        decisionEvidence: {
          ...sampleM2Decision().decisionEvidence,
          kernelEffect: 'deny',
          matchedExceptionStatementId: null,
          matchedConditionIds: [],
        },
        invalidatingFacts: {
          ...sampleM2Decision().invalidatingFacts,
          actionVersion: '2026-12-02',
        },
        approvalRequirement: {
          policyWrites: 7,
          conditions: [],
          defaultOutsideWrite: true,
        },
      })
    );
    expect(versionMismatchAsk.decision).toBe('ask');
    expect(versionMismatchAsk.exceptionApplied).toBe(false);
    expect(versionMismatchAsk.defaultOutsideWrite).toBe(true);
    expect(versionMismatchAsk.requiredApprover).toEqual({
      kind: 'responsible-person-or-admin',
      responsibleUserId: 'usr_owner',
    });

    // 3) Policy denial stays closed
    const denied = projectActionDecisionForSurface(
      'action.read',
      sampleM2Decision({
        decision: 'deny',
        reasons: [
          {
            code: 'denied_by_policy_prohibition',
            statementId: 'pol_prohibit_read',
            message: 'Prohibited by Workspace Policy.',
          },
        ],
        decisionEvidence: {
          ...sampleM2Decision().decisionEvidence,
          kernelEffect: 'deny',
          matchedExceptionStatementId: null,
          matchedConditionIds: ['pol_prohibit_read'],
        },
      })
    );
    expect(denied.decision).toBe('deny');
    expect(denied.exceptionApplied).toBe(false);
    expect(denied.requiredApprover).toBeNull();

    // 4) Unavailable Policy stays closed as unknown with nullable policyWrites
    const unknownDecision = projectActionDecisionForSurface(
      'action.read',
      sampleM2Decision({
        decision: 'unknown',
        reasons: [
          {
            code: 'unknown_policy_unavailable',
            message: 'Workspace Policy could not be read.',
          },
        ],
        decisionEvidence: {
          ...sampleM2Decision().decisionEvidence,
          policyRevision: null,
          policyWrites: null,
          evaluatedRules: null,
          kernelEffect: null,
          matchedExceptionStatementId: null,
          matchedConditionIds: [],
        },
        invalidatingFacts: {
          ...sampleM2Decision().invalidatingFacts,
          policyRevision: null,
          policyWrites: null,
        },
        unknownReason: 'policy_snapshot_unavailable',
      })
    );
    expect(unknownDecision.operation).toBe('read');
    expect(unknownDecision.decision).toBe('unknown');
    expect(unknownDecision.policyRevision).toBeNull();
    expect(unknownDecision.policyWrites).toBeNull();
    expect(unknownDecision.exceptionApplied).toBe(false);
    expect(unknownDecision.unknownReason).toBe('policy_snapshot_unavailable');

    // 5) Redacted Audit link builder carries zero payloads/secrets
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
