import { describe, expect, it } from 'vitest';
import { approvalEffectDetailPlainText, plainApprovalEffect } from './approval-effect';

describe('approval effect plain text', () => {
  it('projects every captured-call argument without JSON syntax', () => {
    const detail = JSON.stringify({
      arguments: {
        recipient: 'customer@example.com',
        lineItems: [{ name: 'Basic', price: 12 }],
        dryRun: false,
        footnote: null,
      },
      argumentsDigest: 'sha256:abc',
      serverId: 'srv_market',
      toolName: 'send_price_sheet',
    });

    const text = approvalEffectDetailPlainText(detail);

    expect(text).toBe(
      [
        'Server: srv_market',
        'Tool: send_price_sheet',
        'Arguments fingerprint: sha256:abc',
        'Arguments:',
        '  Recipient: customer@example.com',
        '  Line items:',
        '    1:',
        '      Name: Basic',
        '      Price: 12',
        '  Dry run: No',
        '  Footnote: None',
      ].join('\n')
    );
    expect(text).not.toContain('{');
    expect(text).not.toContain('}');
    expect(text).not.toContain('[');
    expect(text).not.toContain(']');
  });

  it('decodes exact Plan content and names the scoped grant review', () => {
    const bytes = JSON.stringify({
      intentBasis: { revision: 0, intent: 'Ship the market report' },
      cards: [{ cardId: 'card_report', revision: 0, description: 'Write the report', priority: 1 }],
      permittedAdjustments: 'Reorder steps only.',
      completionEvidence: ['Report Artifact'],
      boundaries: 'Do not publish externally.',
    });
    const detail = JSON.stringify({
      operation: 'goal.plan.approve',
      goalId: 'goal_report',
      planVersionId: 'gp_report',
      digest: `sha256:${'a'.repeat(64)}`,
      bytes,
      goalDomain: {
        digest: `sha256:${'b'.repeat(64)}`,
        statement: {
          scope: {
            subjects: [{ kind: 'agent', id: 'goal-coordinator' }],
            actions: ['artifact.write'],
            resources: [
              {
                kind: 'mcp-tool',
                workspaceId: 'ws_report',
                serverId: 'srv_market',
                toolName: 'save_report',
              },
            ],
          },
          lifetime: {
            uses: 1,
            anchor: {
              kind: 'goal',
              id: 'goal_report',
              owner: { kind: 'workspace', workspaceId: 'ws_report' },
            },
          },
        },
      },
    });

    const text = approvalEffectDetailPlainText(detail);

    expect(text).toContain(
      'This approval includes a scoped grant. Review who may act, the actions, the resources, and when the grant ends.'
    );
    expect(text).toContain('Plan content:');
    expect(text).toContain('Intent: Ship the market report');
    expect(text).toContain('Scoped grant:');
    expect(text).toContain('Who may act:');
    expect(text).toContain('Actions:');
    expect(text).toContain('Resources:');
    expect(text).toContain('Lifetime:');
    expect(text).toContain('Use limit: 1');
    expect(text).not.toContain(bytes);
    expect(text).not.toContain('\\"intentBasis\\"');
  });

  it('fails closed when the complete detail is not a safely projectable JSON object', () => {
    expect(approvalEffectDetailPlainText('not json')).toBeNull();
    expect(approvalEffectDetailPlainText('"plain text"')).toBeNull();
    expect(approvalEffectDetailPlainText('[]')).toBeNull();

    let nested: unknown = null;
    for (let index = 0; index < 520; index += 1) nested = [nested];
    expect(approvalEffectDetailPlainText(JSON.stringify({ arguments: nested }))).toBeNull();
  });

  it('combines the bounded summary with plain complete detail', () => {
    expect(
      plainApprovalEffect({
        status: 'available',
        summary: 'Post the weekly summary once.',
        detail: '{"recipient":"customer@example.com"}',
      })?.text
    ).toBe('Post the weekly summary once.\nRecipient: customer@example.com');
    expect(plainApprovalEffect({ status: 'unavailable', reason: 'No access.' })).toBeNull();
  });
});
