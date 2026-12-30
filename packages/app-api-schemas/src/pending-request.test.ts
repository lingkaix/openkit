import { describe, expect, it } from 'vitest';
import { AppApprovalSchema, ApprovalEffectPreviewSchema } from './pending-request.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const REQUEST_ID = '019af584-1234-7abc-8123-456789abcdef';
const TURN_ID = 'tu_019af584-1234-7abc-8123-456789abcdef';
const USER_ID = 'usr_019af584-1234-7abc-8123-456789abcdef';

describe('ApprovalEffectPreviewSchema', () => {
  it('accepts structured Light App Action approvals on the shared action field and rejects incomplete payloads', () => {
    const appAction = {
      key: { origin: 'app' as const, appId: 'birds', actionId: 'count_birds' },
      version: DIGEST,
      bindingRevision: 1,
      requestId: REQUEST_ID,
      turnId: TURN_ID,
      actor: { kind: 'agent' as const, id: 'worker_1', responsibleUserId: USER_ID },
      representedPerson: USER_ID,
      requiredApprover: { kind: 'responsible-person' as const, responsibleUserId: USER_ID },
      effect: 'write' as const,
      appTitle: 'Birds',
      purpose: 'Record how many birds of one kind were seen.',
      arguments: { kind: 'heron', seen: 2 },
      consequence: 'Runs this Action once with exactly the values of this request.',
    };
    expect(AppApprovalSchema.parse(appAction)).toEqual(appAction);

    const preview = ApprovalEffectPreviewSchema.parse({
      status: 'available',
      summary: 'Run the Action count_birds of the App "Birds"',
      detail: '{"arguments":{"kind":"heron","seen":2}}',
      action: appAction,
    });
    expect(preview).toMatchObject({
      status: 'available',
      action: {
        key: { origin: 'app', appId: 'birds', actionId: 'count_birds' },
        appTitle: 'Birds',
        purpose: 'Record how many birds of one kind were seen.',
        consequence: 'Runs this Action once with exactly the values of this request.',
      },
    });

    const missingTitle = { ...appAction, appTitle: '' };
    expect(AppApprovalSchema.safeParse(missingTitle).success).toBe(false);
    expect(
      ApprovalEffectPreviewSchema.safeParse({
        status: 'available',
        summary: 'Broken',
        detail: '{}',
        action: missingTitle,
      }).success
    ).toBe(false);
  });
});
