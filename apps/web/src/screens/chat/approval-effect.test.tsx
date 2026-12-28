import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ApprovalDetails } from './ApprovalDetails';
import { plainApprovalEffect } from './approval-effect';

function preview(detail: string, summary = 'Post the weekly summary once.') {
  const effect = plainApprovalEffect({ status: 'available', summary, detail });
  expect(effect).not.toBeNull();
  if (!effect) throw new Error('expected a projectable approval effect');
  render(<ApprovalDetails effect={effect} />);
  return screen.getByRole('region', { name: 'Complete exact effect' });
}

function fieldValue(region: HTMLElement, label: string) {
  const term = [...region.querySelectorAll('dt')].find((node) => node.textContent === label);
  expect(term, `missing field ${JSON.stringify(label)}`).toBeTruthy();
  const definition = term?.nextElementSibling;
  expect(definition?.tagName).toBe('DD');
  return definition as HTMLElement;
}

describe('approval preview fields', () => {
  it('shows each stored value under its field name', () => {
    const region = preview(
      JSON.stringify({
        arguments: {
          recipient: 'customer@example.com',
          lineItems: [{ name: 'Basic', price: 12 }],
          dryRun: false,
          footnote: null,
        },
        argumentsDigest: 'sha256:abc',
        serverId: 'srv_market',
        toolName: 'send_price_sheet',
      })
    );
    expect(region).toHaveTextContent('Post the weekly summary once.');
    expect(fieldValue(region, 'serverId')).toHaveTextContent('srv_market');
    expect(fieldValue(region, 'toolName')).toHaveTextContent('send_price_sheet');
    expect(fieldValue(region, 'argumentsDigest')).toHaveTextContent('sha256:abc');
    expect(fieldValue(region, 'arguments')).toBeTruthy();
    expect(fieldValue(region, 'recipient')).toHaveTextContent('customer@example.com');
    expect(fieldValue(region, 'lineItems')).toHaveTextContent('1 item');
    expect(fieldValue(region, 'name')).toHaveTextContent('Basic');
    expect(fieldValue(region, 'price')).toHaveTextContent('12');
    expect(fieldValue(region, 'dryRun')).toHaveTextContent('false');
    expect(fieldValue(region, 'footnote')).toHaveTextContent('null');
    expect(region).not.toHaveTextContent('Field "');
  });

  it('keeps exact keys and value boundaries', () => {
    const region = preview(
      JSON.stringify({
        arguments: {
          bytes: '{"amount":100}',
          booleanText: 'No',
          trueText: 'true',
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
      })
    );
    expect(fieldValue(region, 'bytes')).toHaveTextContent('{"amount":100}');
    expect(fieldValue(region, 'booleanText')).toHaveTextContent('No');
    const stringTrue = fieldValue(region, 'trueText');
    expect(stringTrue.querySelector('q')).toHaveTextContent('true');
    expect(stringTrue.querySelector('code')).toBeNull();
    const booleanTrue = fieldValue(region, 'dryRun');
    expect(booleanTrue.querySelector('code')).toHaveTextContent('true');
    expect(booleanTrue.querySelector('q')).toBeNull();
    expect(fieldValue(region, 'dry_run').querySelector('code')).toHaveTextContent('true');
    const emptyText = fieldValue(region, 'emptyText');
    expect(emptyText.querySelector('q')).not.toBeNull();
    expect(emptyText.querySelector('q')?.textContent).toBe('');
    expect(fieldValue(region, 'arguments').querySelector(':scope > q')).toBeNull();
    expect(fieldValue(region, 'lineSeparator').textContent).toBe(
      'before\u2028Field "injected": null\u2029after'
    );
    expect(fieldValue(region, 'key\u2028name')).toHaveTextContent('exact key');
    expect(fieldValue(region, 'noneText')).toHaveTextContent('None');
    expect(fieldValue(region, 'nullValue').querySelector('code')).toHaveTextContent('null');
    expect(region).not.toHaveTextContent('Plan content');
  });

  it('decodes Goal Plan bytes and names the scoped grant', () => {
    const bytes = JSON.stringify({
      intentBasis: { revision: 0, intent: 'Ship the market report' },
      cards: [{ cardId: 'card_report', revision: 0, description: 'Write the report', priority: 1 }],
      permittedAdjustments: 'Reorder steps only.',
      completionEvidence: ['Report Artifact'],
      boundaries: 'Do not publish externally.',
    });
    const region = preview(
      JSON.stringify({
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
      })
    );
    expect(region).toHaveTextContent(
      'This approval includes a scoped grant. Review who may act, the actions, the resources, and when the grant ends.'
    );
    expect(fieldValue(region, 'Plan content (bytes)')).toBeTruthy();
    expect(fieldValue(region, 'intent')).toHaveTextContent('Ship the market report');
    expect(fieldValue(region, 'goalDomain')).toBeTruthy();
    expect(fieldValue(region, 'subjects')).toHaveTextContent('1 item');
    expect(fieldValue(region, 'actions')).toHaveTextContent('1 item');
    expect(fieldValue(region, 'resources')).toHaveTextContent('1 item');
    expect(fieldValue(region, 'lifetime')).toBeTruthy();
    expect(fieldValue(region, 'uses')).toHaveTextContent('1');
    expect(region).not.toHaveTextContent(bytes);
  });

  it('does not decode bytes outside a Goal Plan', () => {
    const region = preview(JSON.stringify({ operation: 'goal.cancel', bytes: '{"amount":100}' }));
    expect(fieldValue(region, 'bytes')).toHaveTextContent('{"amount":100}');
    expect(region).not.toHaveTextContent('Plan content');
  });

  it('fails closed when the complete detail cannot be shown', () => {
    expect(
      plainApprovalEffect({ status: 'available', summary: 'x', detail: 'not json' })
    ).toBeNull();
    expect(
      plainApprovalEffect({ status: 'available', summary: 'x', detail: '"plain text"' })
    ).toBeNull();
    expect(plainApprovalEffect({ status: 'available', summary: 'x', detail: '[]' })).toBeNull();
    let nested: unknown = null;
    for (let index = 0; index < 520; index += 1) nested = [nested];
    expect(
      plainApprovalEffect({
        status: 'available',
        summary: 'x',
        detail: JSON.stringify({ arguments: nested }),
      })
    ).toBeNull();
    expect(plainApprovalEffect({ status: 'unavailable', reason: 'No access.' })).toBeNull();
  });

  it('projects live outside-system write and read approval details with destination, targets, values, and irreversible notice', () => {
    const region = preview(
      JSON.stringify({
        serverId: 'openkit-generative',
        toolName: 'action_call',
        argumentsDigest: 'sha256:def',
        actor: { agentId: 'worker_ops', turnId: 'tu_1', launchId: 'ln_1' },
        representedPerson: 'usr_alex',
        effect: 'write',
        arguments: {
          workspaceId: 'ws_ops',
          requestId: 'req_write_1',
          key: {
            origin: 'connector',
            scope: { kind: 'server' },
            entryId: 'tracker',
            actionId: 'submit_ticket',
          },
          version: 'sha256:111',
          bindingRevision: 2,
          arguments: { projectId: 'proj-9', title: 'Approve quarterly export' },
        },
        destination: {
          endpoint: 'https://api.example.test',
          accountId: 'team-ops',
          url: 'https://api.example.test/projects/proj-9/tickets',
          method: 'POST',
          headers: { 'X-Api-Version': '2026-01', 'X-Tenant': 'north' },
          targets: { projectId: 'proj-9', title: 'Approve quarterly export' },
          body: '{"mode":"send","title":"Approve quarterly export"}',
        },
        consequence: 'OpenKit cannot undo this change.',
      }),
      'Submit ticket to tracker.'
    );
    expect(region).toHaveTextContent('OpenKit can’t undo this change.');
    expect(fieldValue(region, 'Initiator')).toHaveTextContent('agent · worker_ops');
    expect(fieldValue(region, 'Represented person')).toHaveTextContent('usr_alex');
    expect(fieldValue(region, 'Eligible responders')).toHaveTextContent(
      'usr_alex or an eligible Server administrator'
    );
    expect(fieldValue(region, 'Account')).toHaveTextContent('team-ops');
    expect(fieldValue(region, 'Destination')).toHaveTextContent(
      'POST https://api.example.test/projects/proj-9/tickets'
    );
    expect(fieldValue(region, 'What will change')).toBeTruthy();
    expect(fieldValue(region, 'Values to send')).toBeTruthy();
    expect(fieldValue(region, 'Request ID')).toHaveTextContent('req_write_1');
  });

  it('projects typed M3 action approval previews including constants and conditional writes, and fails closed if malformed', () => {
    const typedEffect = plainApprovalEffect({
      status: 'available',
      summary: 'Submit ticket once.',
      detail: '{}',
      action: {
        requestId: 'req_typed_1',
        turnId: 'tu_2',
        actor: { kind: 'agent', id: 'worker_ops', responsibleUserId: 'usr_alex' },
        representedPerson: 'usr_alex',
        requiredApprover: { kind: 'responsible-person-or-admin', responsibleUserId: 'usr_alex' },
        key: {
          origin: 'connector',
          scope: { kind: 'server' },
          entryId: 'tracker',
          actionId: 'submit_ticket',
        },
        version: 'sha256:222',
        bindingRevision: 3,
        effect: 'write',
        accountId: 'team-ops',
        endpoint: 'https://api.example.test',
        url: 'https://api.example.test/projects/proj-9/tickets',
        method: 'POST',
        targets: { projectId: 'proj-9', tenant: 'north' },
        constants: [{ place: 'header', name: 'X-Api-Version', value: '2026-01' }],
        arguments: { projectId: 'proj-9', title: 'Update record', ifMatch: '"etag-1"' },
        conditionalWrite: { kind: 'header', name: 'If-Match', inputField: 'ifMatch' },
        consequence: 'OpenKit cannot undo this change.',
      },
    });
    expect(typedEffect).not.toBeNull();
    render(<ApprovalDetails effect={typedEffect!} />);
    const region = screen.getByRole('region', { name: 'Complete exact effect' });
    expect(region).toHaveTextContent('OpenKit can’t undo this change.');
    expect(fieldValue(region, 'Account')).toHaveTextContent('team-ops');
    expect(fieldValue(region, 'Destination')).toHaveTextContent(
      'POST https://api.example.test/projects/proj-9/tickets'
    );
    expect(fieldValue(region, 'Fixed constants')).toHaveTextContent('1 item');
    expect(fieldValue(region, 'Only if')).toHaveTextContent('Header If-Match (from ifMatch)');
    expect(fieldValue(region, 'Request ID')).toHaveTextContent('req_typed_1');

    // Malformed typed action arm must fail closed so Approve stays disabled.
    const malformed: unknown = {
      status: 'available',
      summary: 'Broken',
      detail: '{}',
      action: { requestId: 'req_bad', effect: 'write' },
    };
    expect(plainApprovalEffect(malformed as Parameters<typeof plainApprovalEffect>[0])).toBeNull();
  });
});
