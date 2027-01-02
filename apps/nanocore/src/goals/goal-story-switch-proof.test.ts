// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { CONVERSATION_FILE_MEDIA_TYPE } from '@openkit/app-api-schemas';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { workerSessionInputPaths } from '@openkit/worker-protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import { disposeCores, ok, type Person } from '../test-support/core-process.js';
import {
  lastToolResult,
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
  toolNames,
} from '../test-support/model-provider-stub.js';
import {
  accepted,
  eventually,
  openBeforeTheHost,
  seedWorkers,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTurn,
} from '../test-support/outside-host.js';
import { contentDigest } from '../test-support/workspace-content.js';

/**
 * End-to-end living-board Goal Story proof (switch point):
 * 0. Non-responsible Workspace member can propose a card/change & write notes, but cannot accept/order/direct-apply/approve.
 * 1. Goal without an upfront Plan starts Active under human delegation.
 * 2. Sentence + PNG picture uploaded in a conversation becomes a card and reaches the Worker unchanged (Point 25).
 * 3. Two selected cards run at the same time in independent Task Threads.
 * 4. One card is sent back (request-changes) and continued on the same Task Thread without sql-failed.
 * 5. A Goal-scoped Active Rule published mid-Goal is deterministically injected into the next Worker start (and isolated from other Goals / Workspace search).
 * 6. A person's message on a linked conversation Thread is answered in parallel while the Coordinator's work Turn runs (Point 11).
 * 7. A pending board change batch discloses exact operations and applies atomically upon approval.respond.
 */

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function packageOf({ lineage, place }: WorkerTurn) {
  const root = `context/${workerSessionInputPaths(lineage.launchId).contextRelativePath}/`;
  const files = new Map(
    [...place.files].flatMap(([path, bytes]) =>
      path.startsWith(root) ? [[path.slice(root.length), bytes] as const] : []
    )
  );
  const text = (path: string) => files.get(path)?.toString('utf8');
  const manifest = JSON.parse(text('package.json') ?? 'null');
  const originalBytes = (digest: string) => files.get(`originals/${digest.replace('sha256:', '')}`);
  return { text, manifest, originalBytes };
}

function goalRulePage(workspaceId: string, goalId: string, title: string, body: string): string {
  return [
    '---',
    'type: "Rule"',
    'x-openkit-applies-to: ["goal.task.dispatch"]',
    `title: ${JSON.stringify(title)}`,
    'status: "stable"',
    'sources: []',
    'generated: {"by":"human:fixture","at":"2026-12-27T15:00:00.000Z"}',
    'x-openkit-schema-version: "openkit-scope-knowledge-schema-v2"',
    `x-openkit-scope: ${JSON.stringify({ kind: 'workspace', workspaceId })}`,
    `x-openkit-goal-id: ${JSON.stringify(goalId)}`,
    'x-openkit-required-features: ["openkit.knowledge-owner-scope.v1","openkit.knowledge-git-notebook.v1","openkit.knowledge-goal-scope.v1"]',
    'x-openkit-review-state: "user-authored"',
    'x-openkit-sensitivity: "normal"',
    'x-openkit-freshness: "unknown"',
    '---',
    body,
    '',
  ].join('\n');
}

function delegationFor(workspaceId: string, goalId: string) {
  return {
    rootCardId: null,
    scope: {
      subjects: [{ kind: 'agent' as const, id: WORKER_AGENT }],
      resources: [
        {
          kind: 'container' as const,
          container: {
            kind: 'goal' as const,
            id: goalId,
            owner: { kind: 'workspace' as const, workspaceId },
          },
        },
        {
          kind: 'container' as const,
          container: {
            kind: 'workspace' as const,
            id: workspaceId,
            owner: { kind: 'workspace' as const, workspaceId },
          },
        },
      ],
      actions: ['turn.run' as const, 'tool.use' as const],
    },
  };
}

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  const { dataRoot, administrator } = seed.team;
  await arrangeConversationPolicy(dataRoot, administrator.userId);
}, 180_000);

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

describe('Goal living-board end-to-end Story switch proof', () => {
  it('proves all 7 design steps plus member vs owner boundaries against live Core and OutsideHost', async () => {
    const { workspaceId, owner, member } = seed.team;
    let coordinatorBehavior: (request: ModelRequest) => unknown = () => ({ text: 'Idle.' });
    provider.answer = (request) => {
      const tools = toolNames(request);
      if (tools.includes('knowledge_result')) {
        return {
          toolCalls: [
            {
              name: 'knowledge_result',
              arguments: { answer: 'Noted.', citationIds: [], uncertainty: 'None.' },
            },
          ],
        };
      }
      if (tools.includes('goal_task_dispatch')) {
        return coordinatorBehavior(request) as ReturnType<ModelProvider['answer']>;
      }
      // Linked Goal conversation Turn (uses goal-orchestrator role without goal_task_dispatch)
      if (request.raw.includes('How are the launch cards progressing?')) {
        return { text: 'Parallel check-in while work runs.' };
      }
      if (request.raw.includes('human-conversation')) {
        return { text: 'Parallel answer while work runs.' };
      }
      return { text: 'Answered.' };
    };

    seed.needHost();
    const { core, host } = await openBeforeTheHost(seed);
    host.capacity = 2;
    await host.connect();
    host.worker = (turn) => turn.start();
    const call = (
      operation: string,
      input: object = {},
      person: Person = owner,
      requestId = randomUUID()
    ) => core.call(operation, { workspaceId, ...input }, person.session, requestId);

    const waitIdle = async (threadId: string) => {
      await eventually(
        'goal coordinator idle',
        async () => {
          const res = ok(await call('conversation.targets', { threadId }));
          const target = res.targets.find((t: { kind: string }) => t.kind === 'goal-coordinator');
          return target?.availability === 'available' ? true : undefined;
        },
        host
      );
    };

    // --- STEP 1: Goal without an upfront Plan starts Active under human delegation ---
    const createdReqId = randomUUID();
    const expectedGoalId = `g_${createdReqId}`;
    const created = ok(
      await call(
        'goal.create',
        {
          intent: 'Ship launch page without upfront plan',
          delegation: delegationFor(workspaceId, expectedGoalId),
        },
        owner,
        createdReqId
      )
    );
    const { goalId, threadId: goalThreadId } = created.goal as { goalId: string; threadId: string };
    expect(goalId).toBe(expectedGoalId);
    expect(created.goal.paused).toBeNull();
    expect(created.goal.delegationRevision).toBe(0);
    await waitIdle(goalThreadId);

    // --- STEP 2 PREP: Person sends a sentence + PNG picture in a linked Goal conversation Thread ---
    const linkedForBrief = ok(
      await call('goal.conversation.link', {
        threadId: goalThreadId,
        goalId,
        title: 'Design brief',
      })
    );
    const talkThreadId = (linkedForBrief.conversationThreadIds as string[])[0]!;
    const briefTarget = ok(
      await call('conversation.targets', { threadId: talkThreadId })
    ).targets.find((t: { kind: string }) => t.kind === 'goal-coordinator');
    expect(briefTarget).toMatchObject({ availability: 'available' });

    const pictureDigest = contentDigest(PNG_BYTES);
    const msgReqId = randomUUID();
    const sentence = 'Build the launch header using this exact logo sketch.';
    const meta = Buffer.from(
      JSON.stringify({
        workspaceId,
        threadId: talkThreadId,
        targetRef: briefTarget.targetRef,
        input: sentence,
        artifactRefs: [],
        fileInputs: [
          {
            name: 'logo-sketch.png',
            mediaType: 'image/png',
            sizeBytes: PNG_BYTES.byteLength,
            contentDigest: pictureDigest,
          },
        ],
        requestId: msgReqId,
      })
    );
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(meta.byteLength);
    const uploadReply = await core.request(
      '/api/app/operations/conversation.submit',
      {
        headers: {
          'content-type': CONVERSATION_FILE_MEDIA_TYPE,
          'x-openkit-request-id': msgReqId,
        },
        body: Buffer.concat([lenBuf, meta, PNG_BYTES]),
        ...{ duplex: 'half' },
      },
      owner.session
    );
    expect(uploadReply.status, JSON.stringify(uploadReply.body)).toBe(200);
    const uploadedTurnId = (uploadReply.body as { turn: { id: string } }).turn.id;
    const talkItems = ok(await call('thread.items', { threadId: talkThreadId })).items as Array<{
      id: string;
      type: string;
      turnId: string;
    }>;
    const userMsgItem = talkItems.find(
      (i) => i.turnId === uploadedTurnId && i.type === 'user-message'
    );
    expect(userMsgItem).toBeDefined();
    const itemDigest = `sha256:${sha256CanonicalJson(userMsgItem)}`;

    // --- STEP 0: Non-responsible Workspace member rights (can propose/comment, cannot accept/edit/approve) ---
    const memberProposed = ok(
      await call(
        'goal.card.create',
        {
          threadId: goalThreadId,
          goalId,
          description: 'Member proposed accessibility check',
          disposition: 'proposed',
        },
        member
      )
    );
    const proposedCard = memberProposed.cards.find(
      (c: { description: string }) => c.description === 'Member proposed accessibility check'
    );
    expect(proposedCard).toMatchObject({ disposition: 'proposed' });

    const memberNote = await call(
      'goal.entry.add',
      {
        threadId: goalThreadId,
        goalId,
        entry: {
          goalId,
          cardId: proposedCard.cardId,
          cardRevision: proposedCard.revision,
          kind: 'note',
          body: 'Member observation note.',
        },
      },
      member
    );
    expect(memberNote.status).toBe(200);

    // Member cannot create a selected card directly
    const memberSelected = await call(
      'goal.card.create',
      {
        threadId: goalThreadId,
        goalId,
        description: 'Unauthorized selected card',
        disposition: 'selected',
      },
      member
    );
    expect(memberSelected.status).toBe(403);

    // Member cannot accept their own proposed card (goal.card.edit -> backlog)
    const memberAcceptEdit = await call(
      'goal.card.edit',
      {
        threadId: goalThreadId,
        goalId,
        cardId: proposedCard.cardId,
        expectedRevision: proposedCard.revision,
        description: proposedCard.description,
        disposition: 'backlog',
      },
      member
    );
    expect(memberAcceptEdit.status).toBe(403);

    // Member cannot direct-apply a board change batch
    const memberDirectBatch = await call(
      'goal.change.propose',
      {
        threadId: goalThreadId,
        goalId,
        summary: 'Unauthorized direct batch',
        applyDirectly: true,
        operations: [{ op: 'card.create', description: 'Bypass', disposition: 'selected' }],
      },
      member
    );
    expect(memberDirectBatch.status).toBe(403);

    // Member CAN propose a pending board change batch for the responsible person to decide
    const memberPendingBatch = ok(
      await call(
        'goal.change.propose',
        {
          threadId: goalThreadId,
          goalId,
          summary: 'Member proposes board change for owner approval',
          applyDirectly: false,
          operations: [
            {
              op: 'card.edit',
              cardId: proposedCard.cardId,
              expectedRevision: proposedCard.revision,
              description: 'Accepted accessibility check',
              disposition: 'backlog',
            },
          ],
        },
        member
      )
    );
    const pendingReq = memberPendingBatch.requests.find(
      (r: { operation: string; state: string }) =>
        r.operation === 'goal.change.propose' && r.state === 'pending'
    );
    expect(pendingReq).toBeDefined();

    // Member cannot approve their own pending proposal
    const memberApprove = await call(
      'approval.respond',
      {
        threadId: goalThreadId,
        turnId: pendingReq.turnId,
        approvalRequestId: pendingReq.requestId,
        decision: 'granted',
      },
      member
    );
    expect(memberApprove.status).toBe(403);

    // --- STEP 7: Owner reads exact pending board change operations and approves via approval.respond ---
    const ownerViewBeforeApprove = ok(
      await call('goal.read', { threadId: goalThreadId, goalId }, owner)
    );
    const ownerPendingReq = ownerViewBeforeApprove.requests.find(
      (r: { requestId: string }) => r.requestId === pendingReq.requestId
    );
    expect(ownerPendingReq.exactIntent.operations).toMatchObject([
      {
        op: 'card.edit',
        cardId: proposedCard.cardId,
        description: 'Accepted accessibility check',
        disposition: 'backlog',
      },
    ]);
    const ownerApprove = await call(
      'approval.respond',
      {
        threadId: goalThreadId,
        turnId: pendingReq.turnId,
        approvalRequestId: pendingReq.requestId,
        decision: 'granted',
      },
      owner
    );
    expect(ownerApprove.status).toBe(200);
    const afterApprove = ok(await call('goal.read', { threadId: goalThreadId, goalId }));
    expect(
      afterApprove.cards.find((c: { cardId: string }) => c.cardId === proposedCard.cardId)
    ).toMatchObject({
      description: 'Accepted accessibility check',
      disposition: 'backlog',
    });

    // --- STEP 2 + STEP 3: Create 2 selected cards (Card 1 pins the sentence + PNG picture!) & dispatch BOTH simultaneously ---
    const withCard1 = ok(
      await call('goal.card.create', {
        threadId: goalThreadId,
        goalId,
        description: 'Build header from sketch',
        disposition: 'selected',
        upstreamInputs: [
          {
            kind: 'item',
            threadId: talkThreadId,
            turnId: uploadedTurnId,
            itemId: userMsgItem!.id,
            digest: itemDigest,
          },
        ],
      })
    );
    const card1 = withCard1.cards.find(
      (c: { description: string }) => c.description === 'Build header from sketch'
    );
    const withCard2 = ok(
      await call('goal.card.create', {
        threadId: goalThreadId,
        goalId,
        description: 'Write launch copy',
        disposition: 'selected',
      })
    );
    const card2 = withCard2.cards.find(
      (c: { description: string }) => c.description === 'Write launch copy'
    );
    await waitIdle(goalThreadId);

    const dispatchRequest = (objective: string) => ({
      objective,
      acceptanceCriteria: ['Complete the card as specified.'],
      resources: delegationFor(workspaceId, goalId).scope.resources.map((resource) => ({
        kind: 'policy',
        resource,
        reason: 'Work under the active Goal delegation.',
      })),
      expectedArtifacts: [],
      verification: [{ kind: 'manual', description: 'Verify result.' }],
      reviewPolicy: { required: false, reviewers: ['human'], instructions: 'Review once.' },
      escalationConditions: [],
    });

    // Coordinator dispatches BOTH Card 1 and Card 2 in one wake!
    let dispatchedBatch1 = false;
    const toolErrors: unknown[] = [];
    const inspectToolResults = (request: ModelRequest) => {
      const msgs = (request.body?.messages ?? []) as Array<{ role: string; content?: string }>;
      const toolMsgs = msgs.filter((m) => m.role === 'tool');
      for (const m of toolMsgs) {
        if (!m.content) continue;
        try {
          const parsed = JSON.parse(m.content);
          if (parsed && typeof parsed === 'object' && ('code' in parsed || parsed.ok === false)) {
            toolErrors.push(parsed);
          }
        } catch {
          // ignore non-json
        }
      }
      return toolMsgs.length;
    };
    coordinatorBehavior = (request) => {
      const count = inspectToolResults(request);
      if (!dispatchedBatch1 && count === 0) {
        return {
          toolCalls: [
            {
              name: 'goal_task_dispatch',
              arguments: {
                cardId: card1.cardId,
                cardRevision: card1.revision,
                intentRevision: 0,
                agentId: WORKER_AGENT,
                request: dispatchRequest('Build launch header from the pinned message and sketch.'),
              },
            },
            {
              name: 'goal_task_dispatch',
              arguments: {
                cardId: card2.cardId,
                cardRevision: card2.revision,
                intentRevision: 0,
                agentId: WORKER_AGENT,
                request: dispatchRequest('Draft launch copy in parallel.'),
              },
            },
          ],
        };
      }
      dispatchedBatch1 = true;
      return { text: 'Dispatched two cards in parallel.' };
    };
    // Trigger Coordinator wake via note
    ok(
      await call('goal.entry.add', {
        threadId: goalThreadId,
        goalId,
        entry: {
          goalId,
          cardId: null,
          cardRevision: null,
          kind: 'note',
          body: 'Start both cards now.',
        },
      })
    );

    // Wait for BOTH Workers to launch concurrently on OutsideHost!
    await eventually(
      'two concurrent Workers',
      async () => {
        if (toolErrors.length > 0) throw new Error(`Tool error: ${JSON.stringify(toolErrors)}`);
        return host.turns.length >= 2 ? true : undefined;
      },
      host
    );
    const worker1 = host.turns.find((t) => t.input.includes('Build launch header'))!;
    const worker2 = host.turns.find((t) => t.input.includes('Draft launch copy'))!;
    expect(worker1).toBeDefined();
    expect(worker2).toBeDefined();
    expect(worker1.lineage.threadId).not.toBe(worker2.lineage.threadId);

    // Verify Step 2 (Point 25): Worker 1 received BOTH the exact sentence AND exact unchanged PNG picture bytes!
    const pkg1 = packageOf(worker1);
    expect(pkg1.text(`sources/card-inputs/${userMsgItem!.id}.md`)).toBe(sentence);
    const pngOriginal = pkg1.originalBytes(pictureDigest);
    expect(pngOriginal).toBeDefined();
    expect(Buffer.compare(pngOriginal!, PNG_BYTES)).toBe(0);
    expect(
      pkg1.manifest.sourceFiles.some(
        (s: { packagePath: string; originalDigest: string; mediaType: string }) =>
          s.packagePath === `sources/card-input-files/${userMsgItem!.id}/0.txt` &&
          s.originalDigest === pictureDigest &&
          s.mediaType === 'image/png'
      )
    ).toBe(true);

    // Finish Worker 1 and Worker 2
    worker1.say('First draft of header.');
    accepted(await worker1.finish());
    worker2.say('Launch copy ready.');
    accepted(await worker2.finish());
    await waitIdle(goalThreadId);

    // --- STEP 5: Add a Goal-scoped Active Rule mid-Goal (and verify isolation from Goal B / Workspace) ---
    const { notebookRevision } = ok(await call('knowledge.notebook.list'));
    const ruleId = 'goal-a-active-rule';
    const rulePath = `knowledge/rules/${ruleId}.md`;
    const rule = goalRulePage(
      workspaceId,
      goalId,
      'Goal A Contrast Rule',
      'MANDATORY-GOAL-A-RULE: Header contrast ratio must be at least 7:1.'
    );
    expect(pkg1.text(rulePath)).toBeUndefined();
    ok(
      await call('knowledge.notebook.create', {
        baseRevision: notebookRevision,
        path: `${ruleId}.md`,
        summary: 'Add mid-goal active rule',
        content: rule,
      })
    );

    // --- STEP 4 + STEP 5 VERIFICATION: Send Card 1 back (request-changes) and continue SAME Thread ---
    const deliveryItem = await eventually(
      'Worker 1 delivery in card 1 Task Thread',
      async () => {
        if (toolErrors.length > 0) throw new Error(`Tool error: ${JSON.stringify(toolErrors)}`);
        const card1Items = ok(await call('thread.items', { threadId: worker1.lineage.threadId }))
          .items as Array<{ id: string; type: string }>;
        return card1Items.find((i) => i.type === 'assistant-message');
      },
      host
    );
    const card1Latest = ok(await call('goal.read', { threadId: goalThreadId, goalId })).cards.find(
      (c: { cardId: string }) => c.cardId === card1.cardId
    );
    ok(
      await call('goal.entry.add', {
        threadId: goalThreadId,
        goalId,
        entry: {
          goalId,
          cardId: card1.cardId,
          cardRevision: card1Latest.revision,
          kind: 'review',
          outcome: 'request-changes',
          category: 'quality',
          deliveryItemId: deliveryItem.id,
          deliveryDigest: `sha256:${sha256CanonicalJson(deliveryItem)}`,
          body: 'Increase header contrast to 7:1.',
        },
      })
    );

    // Coordinator continues Worker 1 on the SAME Task Thread (proving no sql-failed AND mid-Goal Rule injection!)
    let continuedCard1 = false;
    coordinatorBehavior = (request) => {
      const last = lastToolResult(request);
      if (last !== undefined && typeof last === 'object' && last !== null && 'code' in last) {
        toolErrors.push(last);
      }
      if (!continuedCard1 && last === undefined) {
        return {
          toolCalls: [
            {
              name: 'goal_task_dispatch',
              arguments: {
                cardId: card1.cardId,
                cardRevision: card1Latest.revision,
                intentRevision: 0,
                threadId: worker1.lineage.threadId,
                agentId: WORKER_AGENT,
                request: dispatchRequest('Apply contrast fix per review.'),
              },
            },
          ],
        };
      }
      continuedCard1 = true;
      return { text: 'Continued card 1 on same Thread.' };
    };
    ok(
      await call('goal.entry.add', {
        threadId: goalThreadId,
        goalId,
        entry: {
          goalId,
          cardId: null,
          cardRevision: null,
          kind: 'note',
          body: 'Continue header card now.',
        },
      })
    );

    await eventually(
      'continued Worker turn on same Thread',
      async () => {
        if (toolErrors.length > 0) throw new Error(`Tool error: ${JSON.stringify(toolErrors)}`);
        return host.turns.length >= 3 ? true : undefined;
      },
      host
    );
    const worker1Turn2 = host.turns[2]!;
    expect(worker1Turn2.lineage.threadId).toBe(worker1.lineage.threadId);
    const pkg1Turn2 = packageOf(worker1Turn2);
    // Notebook publication normalizes YAML and records the publisher. The authored body stays exact.
    const published = pkg1Turn2.text(rulePath);
    expect(published?.split('\n---\n')[1]).toBe(rule.split('\n---\n')[1]);
    expect(pkg1Turn2.manifest.knowledgeSelections).toContainEqual(
      expect.objectContaining({
        knowledgePageId: ruleId,
        packagePath: rulePath,
        contentDigest: contentDigest(published!),
      })
    );

    // Verify general Workspace notebook listing without Goal A scope does not expose Goal A's Rule
    const generalList = ok(await call('knowledge.notebook.list', {}));
    expect(JSON.stringify(generalList)).not.toContain('Goal A Contrast Rule');

    worker1Turn2.say('Updated header with 7:1 contrast.');
    accepted(await worker1Turn2.finish());
    await waitIdle(goalThreadId);

    // --- STEP 6: Person's message answered in parallel on linked conversation Thread WHILE work Turn runs ---
    const linked = ok(
      await call('goal.conversation.link', {
        threadId: goalThreadId,
        goalId,
        title: 'Owner check-in',
      })
    );
    const convThreadId = (linked.conversationThreadIds as string[]).find(
      (id) => id !== talkThreadId
    )!;
    expect(convThreadId).toBeDefined();
    expect(convThreadId).not.toBe(talkThreadId);
    const convItemsBefore = ok(await call('thread.items', { threadId: convThreadId }))
      .items as Array<{ type: string }>;
    expect(convItemsBefore.filter((item) => item.type === 'assistant-message')).toHaveLength(0);

    // Hold the Goal work Thread's Coordinator Turn open with a deferred promise!
    let releaseWorkTurn!: () => void;
    let workTurnHeld = false;
    const workTurnStarted = new Promise<void>((resolve) => {
      coordinatorBehavior = () => {
        if (!workTurnHeld) {
          workTurnHeld = true;
          resolve();
          return new Promise((done) => {
            releaseWorkTurn = () => done({ text: 'Work turn completed after parallel chat.' });
          });
        }
        return { text: 'Idle.' };
      };
    });
    ok(
      await call('goal.entry.add', {
        threadId: goalThreadId,
        goalId,
        entry: {
          goalId,
          cardId: null,
          cardRevision: null,
          kind: 'note',
          body: 'Wake work loop and keep it busy.',
        },
      })
    );
    await workTurnStarted;

    // Confirm Goal work Thread is BUSY, while linked conversation Thread target is AVAILABLE!
    const workTargets = ok(await call('conversation.targets', { threadId: goalThreadId }));
    expect(
      workTargets.targets.find((t: { kind: string }) => t.kind === 'goal-coordinator')
    ).toMatchObject({ availability: 'busy' });

    const convTargets = ok(await call('conversation.targets', { threadId: convThreadId }));
    const convCoordTarget = convTargets.targets.find(
      (t: { kind: string }) => t.kind === 'goal-coordinator'
    );
    expect(convCoordTarget).toMatchObject({ availability: 'available' });

    // Submit a person's message to the linked conversation Thread WHILE the work Turn is still running!
    const parallelReqId = randomUUID();
    const convReply = ok(
      await call(
        'conversation.submit',
        {
          threadId: convThreadId,
          targetRef: convCoordTarget.targetRef,
          input: 'How are the launch cards progressing?',
          artifactRefs: [],
        },
        owner,
        parallelReqId
      )
    );
    expect(convReply.receivingThreadId).toBe(convThreadId);
    // Poll until the Coordinator answers in the linked conversation Thread BEFORE releasing the work Turn!
    await eventually(
      'parallel conversation answer while work runs',
      async () => {
        const items = ok(await call('thread.items', { threadId: convThreadId })).items as Array<{
          type: string;
          text?: string;
        }>;
        const ans = items.find((i) => i.type === 'assistant-message');
        return ans?.text?.includes('Parallel check-in while work runs.') ? true : undefined;
      },
      host
    );

    // Release the work Turn cleanly!
    coordinatorBehavior = () => ({ text: 'Idle.' });
    releaseWorkTurn();
    await waitIdle(goalThreadId);

    // Verify linked conversation replay preserves original 'answered' response even after goal.cancel!
    const beforeCancel = ok(await call('goal.read', { threadId: goalThreadId, goalId }));
    const preview = ok(
      await call('work.cascade-preview', {
        threadId: goalThreadId,
        goalId,
        action: 'goal.cancel',
      })
    );
    ok(
      await call('goal.cancel', {
        threadId: goalThreadId,
        goalId,
        expectedRevision: beforeCancel.goal.changeRevision,
        reason: 'Done proving switch point.',
        ...(preview.confirmationRequired
          ? { confirmCascadeDigest: preview.confirmationDigest }
          : {}),
      })
    );
    const replayAfterCancel = await call(
      'conversation.submit',
      {
        threadId: convThreadId,
        targetRef: convCoordTarget.targetRef,
        input: 'How are the launch cards progressing?',
        artifactRefs: [],
      },
      owner,
      parallelReqId
    );
    expect(replayAfterCancel.status).toBe(200);
    expect(replayAfterCancel.body).toMatchObject({
      outcome: 'answered',
      receivingThreadId: convThreadId,
    });
  }, 180_000);
});
