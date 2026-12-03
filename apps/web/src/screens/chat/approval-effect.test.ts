import { describe, expect, it } from 'vitest';
import { approvalEffectDetailPlainText, plainApprovalEffect } from './approval-effect';

describe('approval effect plain text', () => {
  it('projects every captured-call argument as exact plain structure', () => {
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
        'Field "serverId": text "srv_market"',
        'Field "toolName": text "send_price_sheet"',
        'Field "argumentsDigest": text "sha256:abc"',
        'Field "arguments": object',
        '  Field "recipient": text "customer@example.com"',
        '  Field "lineItems": array',
        '    Item 1: object',
        '      Field "name": text "Basic"',
        '      Field "price": number 12',
        '  Field "dryRun": boolean no',
        '  Field "footnote": null',
      ].join('\n')
    );
  });

  it('preserves exact captured argument keys, scalar types, and value boundaries', () => {
    const detail = JSON.stringify({
      arguments: {
        bytes: '{"amount":100}',
        booleanText: 'No',
        dry_run: true,
        dryRun: true,
        emptyText: '',
        lineSeparator: 'before\u2028Field "injected": null\u2029after',
        noneText: 'None',
        nullValue: null,
        'key\u2028name': 'exact key',
      },
      argumentsDigest: 'sha256:abc',
      serverId: 'srv_market',
      toolName: 'send_price_sheet',
    });

    const text = approvalEffectDetailPlainText(detail);

    expect(text).toContain('  Field "bytes": text "{\\"amount\\":100}"');
    expect(text).toContain('  Field "booleanText": text "No"');
    expect(text).toContain('  Field "dry_run": boolean yes');
    expect(text).toContain('  Field "dryRun": boolean yes');
    expect(text).toContain('  Field "emptyText": text ""');
    expect(text).toContain(
      '  Field "lineSeparator": text "before\\u2028Field \\"injected\\": null\\u2029after"'
    );
    expect(text).toContain('  Field "key\\u2028name": text "exact key"');
    expect(text).toContain('  Field "noneText": text "None"');
    expect(text).toContain('  Field "nullValue": null');
    expect(text).not.toContain('Plan content (field "bytes")');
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
    expect(text).toContain('Plan content (field "bytes"): object');
    expect(text).toContain('Field "intent": text "Ship the market report"');
    expect(text).toContain('Field "goalDomain": object');
    expect(text).toContain('Field "subjects": array');
    expect(text).toContain('Field "actions": array');
    expect(text).toContain('Field "resources": array');
    expect(text).toContain('Field "lifetime": object');
    expect(text).toContain('Field "uses": number 1');
    expect(text).not.toContain(bytes);
    expect(text).not.toContain('\\"intentBasis\\"');
  });

  it('does not decode bytes outside the governed Goal Plan position', () => {
    const bytes = '{"amount":100}';
    const text = approvalEffectDetailPlainText(JSON.stringify({ operation: 'goal.cancel', bytes }));

    expect(text).toContain('Field "bytes": text "{\\"amount\\":100}"');
    expect(text).not.toContain('Plan content');
    expect(text).not.toContain('Amount');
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
    ).toBe('Post the weekly summary once.\nField "recipient": text "customer@example.com"');
    expect(plainApprovalEffect({ status: 'unavailable', reason: 'No access.' })).toBeNull();
  });
});
