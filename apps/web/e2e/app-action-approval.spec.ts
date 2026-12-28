import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import {
  arrangePolicy,
  arrangeToolRestriction,
} from '../../nanocore/src/test-support/conversation-policy.js';
import { accepted, completeTurn } from '../../nanocore/src/test-support/outside-host.js';
import { expectNoHorizontalOverflow, ownerOperations } from './_lib/person-operations.js';
import {
  type IsolatedWebStack,
  ownerCookie,
  signInStandInOwner,
  startIsolatedWebStack,
} from './_lib/servers.js';

const FEEDBACK = {
  format: 'openkit.light-app',
  schemaVersion: 1,
  title: 'Team feedback',
  purpose: 'Keep what members say about the product.',
  collections: [
    {
      name: 'feedback',
      type: 'base',
      description: 'What members say.',
      fields: [{ name: 'text', type: 'text', required: true, description: 'The words.' }],
      indexes: [],
    },
  ],
  exports: [
    {
      id: 'add_feedback',
      purpose: 'Keep the feedback of one member.',
      objectType: 'feedback',
      command: 'kernel.records.create',
      collection: 'feedback',
      fields: [{ field: 'text', dataClass: 'workspace' }],
    },
  ],
};

let stack: IsolatedWebStack | null = null;
test.afterEach(async () => {
  await stack?.stop();
  stack = null;
});

test('a member reads which App gets which entry, approves it, and sees that it was added', async ({
  page,
}) => {
  test.setTimeout(240_000);
  stack = await startIsolatedWebStack({ mode: 'server', useSimulator: true, withWorkers: true });
  const { demo, host, owner, dataRoot, coreUrl, webUrl } = stack;
  if (!demo || !host || !owner) throw new Error('Expected a Workspace, a Host and an owner.');
  const { workspaceId, threadId } = demo;
  const operation = ownerOperations(stack);
  const session = ownerCookie(stack);
  const { userId } = (await operation('user.lookup', { selector: { email: owner.email } })) as {
    userId: string;
  };
  const { appId, schemaDigest, schemaRevision } = (await operation('kernel.apps.create', {
    workspaceId,
    ...FEEDBACK,
  })) as { appId: string; schemaDigest: string; schemaRevision: number };
  const action = {
    key: { origin: 'app', appId, actionId: 'add_feedback' },
    version: schemaDigest,
    bindingRevision: schemaRevision,
  };
  const entries = async () => {
    const { items } = (await operation('kernel.records.list', {
      ...{ workspaceId, appId, collection: 'feedback', schemaRevision },
    })) as { items: { data: { text: string } }[] };
    return items.map(({ data }) => data.text).sort();
  };
  /** Reads the waiting request on the page that is open, and approves it. */
  const approve = async (text: string) => {
    await expect(
      page.getByText('Run the Action add_feedback of the App "Team feedback"').first()
    ).toBeVisible({ timeout: 20_000 });
    const review = page.getByRole('button', {
      name: 'Review: Run the Action add_feedback of the App "Team feedback"',
    });
    if (await review.isVisible()) await review.click();
    await expect(page.getByText(/Keep the feedback of one member\./).first()).toBeVisible();
    await expect(page.getByRole('term').filter({ hasText: /^text$/ })).toBeVisible();
    await expect(
      page
        .getByRole('definition')
        .filter({ hasText: new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) })
    ).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await page.getByRole('button', { name: 'Confirm approval' }).click();
    await expect(page.getByText('Approved. The approved call ran.')).toBeVisible({
      timeout: 20_000,
    });
  };

  // In a chat, the Worker calls the Action, and the use of this Tool waits for the member.
  await stack.restartCore(() =>
    arrangeToolRestriction(dataRoot, userId, {
      ...{ workspaceId, userId, effect: 'require_approval' },
      ...{ serverId: 'openkit-generative', toolName: 'action_call' },
    })
  );
  const slow = 'The search is slow.';
  let finishWorkerTurn!: () => void;
  const workerFinished = new Promise<void>((resolve) => {
    finishWorkerTurn = resolve;
  });
  host.worker = async (turn) => {
    host.worker = completeTurn;
    try {
      await turn.start();
      accepted(
        await turn.tool('openkit-generative', 'action_call', {
          ...action,
          arguments: { text: slow },
        })
      );
      turn.say('Your feedback waits for your approval.');
      accepted(await turn.finish());
    } finally {
      finishWorkerTurn();
    }
  };
  await signInStandInOwner(stack, page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await operation('task.start', { workspaceId, threadId, input: `Add my feedback: ${slow}` });
  await workerFinished;
  await page.goto(`${webUrl}/chat/${workspaceId}/${threadId}`);
  await approve(slow);
  expect(await entries()).toEqual([slow]);

  // An agent of the member outside OpenKit calls it, and a rule about Actions asks the member.
  // Keep the earlier Tool restriction alongside the Action rule so the administrator does not self-widen.
  const place = {
    owner: { kind: 'workspace' as const, workspaceId },
    kind: 'workspace' as const,
    id: workspaceId,
  };
  await stack.restartCore(() =>
    arrangePolicy(dataRoot, userId, [
      {
        id: 'restricted-tool',
        effect: 'require_approval',
        scope: {
          subjects: [{ kind: 'human', id: userId }],
          actions: ['tool.use'],
          resources: [
            {
              kind: 'mcp-tool',
              workspaceId,
              serverId: 'openkit-generative',
              toolName: 'action_call',
            },
          ],
        },
        lifetime: { anchor: place },
      },
      {
        id: 'action-rule-0',
        effect: 'require_approval',
        scope: {
          subjects: [{ kind: 'human', id: userId }],
          actions: ['action.execute'],
          resources: [{ kind: 'container', container: place }],
        },
        lifetime: { anchor: place },
      },
    ])
  );
  const dark = 'Dark mode is good.';
  const requestId = randomUUID();
  const reply = await fetch(`${coreUrl}/api/app/operations/action.call`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-openkit-request-id': requestId,
      ...session,
    },
    body: JSON.stringify({ workspaceId, ...action, requestId, arguments: { text: dark } }),
  });
  const { code, details } = (await reply.json()) as { code: string; details: { threadId: string } };
  expect(code).toBe('approval_required');
  expect(await entries()).toEqual([slow]);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${webUrl}/chat/${workspaceId}/${details.threadId}`);
  await approve(dark);
  expect(await entries()).toEqual([dark, slow]);
});
