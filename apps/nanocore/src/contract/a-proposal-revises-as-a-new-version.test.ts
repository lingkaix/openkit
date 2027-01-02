// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { sha256Hex } from '@openkit/protocol/digest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { KnowledgeNotebook } from '../knowledge/notebook.js';
import { parseOkfDocument, stringFrontmatterField } from '../knowledge/okf.js';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  applyStandingConfig,
  type Core,
  copyRoot,
  disposeCores,
  ok,
  openSession,
  readStandingConfig,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  lastToolResult,
  type ModelProvider,
  type ModelReply,
  type ModelRequest,
  startModelProvider,
  toolNames,
} from '../test-support/model-provider-stub.js';
import { openNotebook } from '../test-support/notebook.js';
import { openThreeNotebooks, THREE_NOTEBOOKS } from '../test-support/three-notebooks.js';
import { page } from '../test-support/workspace-content.js';

/*
 * A Proposal whose page moved on is refused without publishing, and the Knowledge Manager drafts a
 * new immutable version on the current revision so the person sees the A-to-B change and decides
 * the new version. Superseded versions, foreign revisions, and decided Proposals are refused.
 * Two Proposals adding separate pages accept with one decision each without conflicting on index.md.
 * (A-KNW-7, A-KNW-8, A-KNW-9, A-KNW-10, A-KNW-13, A-KNW-23, A-KNW-24, A-KNW-25, A-KNW-26)
 */

// biome-ignore lint/suspicious/noExplicitAny: API responses are read by their documented members.
type Any = any;

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
let notebooks: ReturnType<typeof openThreeNotebooks>;

const digestOf = (text: string) => `sha256:${sha256Hex(text)}`;

function maintenanceTask(request: ModelRequest): Any {
  for (const [text] of JSON.stringify(request.body).matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
    const value: string = JSON.parse(text);
    if (value.startsWith('{"task":"maintenance"')) return JSON.parse(value);
  }
  throw new Error('The model received no maintenance task.');
}

function playMaintenanceEdit(
  changes: Readonly<Record<string, string | null>>,
  textOf: (id: string, body: string) => string,
  summary: string,
  onTask?: (task: Any) => void
): () => string | undefined {
  let refusal: string | undefined;
  let unread: string[] | undefined;
  let capturedTask = false;
  const steps = [
    () => ({
      toolCalls: [
        {
          name: 'knowledge_notebook_edit',
          arguments: {
            changes: Object.entries(changes).map(([id, body]) =>
              body === null
                ? { path: `${id}.md`, remove: true }
                : { path: `${id}.md`, content: textOf(id, body) }
            ),
          },
        },
      ],
    }),
    () => ({ toolCalls: [{ name: 'knowledge_notebook_update', arguments: { summary } }] }),
  ];
  provider.answer = (request): ModelReply => {
    const task = maintenanceTask(request);
    if (!capturedTask) {
      capturedTask = true;
      onTask?.(task);
    }
    unread ??= task.pages
      .filter(({ path }: { path: string }) => Object.hasOwn(changes, path.replace(/\.md$/, '')))
      .map(({ pageId }: { pageId: string }) => pageId);
    const pageId = unread!.shift();
    if (pageId !== undefined) {
      return { toolCalls: [{ name: 'knowledge_page_read', arguments: { pageId } }] };
    }
    const step = steps.shift();
    if (step) return step();
    refusal ??= `Core did not take the changes: ${JSON.stringify(lastToolResult(request))}`;
    return { text: 'Stopping.' };
  };
  return () => refusal;
}

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  await configureModelProvider(core, team.administrator.session, provider);
  notebooks = openThreeNotebooks({ core: () => core, provider, team });
  // Memory maintenance requires a private conversation of its person.
  ok(
    await core.call(
      'thread.create',
      { workspaceId: team.workspaceId, name: 'Mine' },
      team.owner.session
    )
  );
});

beforeEach(async () => {
  core = await runningCore(core);
  provider.requests.length = 0;
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

describe.each(THREE_NOTEBOOKS)('Proposal versions for %s', (name) => {
  const scopeConfig = () => {
    const { workspaceId, owner, administrator } = team;
    if (name === 'Workspace Knowledge') {
      return {
        maintainOp: 'knowledge.maintain',
        maintainBase: { workspaceId },
        proposalOp: 'knowledge.proposal',
        proposalBase: { workspaceId },
        ownerScope: { kind: 'workspace', workspaceId } as const,
        person: owner,
        auditOp: 'audit.workspace-list',
        auditInput: { workspaceId, limit: 100 },
        auditCaller: owner.session,
      };
    }
    if (name === 'Memory') {
      return {
        maintainOp: 'memory.maintain',
        maintainBase: { workspaceId },
        proposalOp: 'memory.proposal',
        proposalBase: {},
        ownerScope: { kind: 'user', userId: owner.userId } as const,
        person: owner,
        auditOp: null,
        auditInput: null,
        auditCaller: null,
      };
    }
    return {
      maintainOp: 'knowledge.server.maintain',
      maintainBase: {},
      proposalOp: 'knowledge.server.proposal',
      proposalBase: {},
      ownerScope: { kind: 'server' } as const,
      person: administrator,
      auditOp: 'audit.server-list',
      auditInput: { limit: 100 },
      auditCaller: administrator.session,
    };
  };

  it('refuses a moved page with changed_page_conflict, revises as v2 showing the A-to-B diff, refuses v1, and publishes v2', async () => {
    const notebook = notebooks[name];
    const cfg = scopeConfig();
    const revA = await notebook.publish({ canal: 'Water is shallow.' });
    const v1 = await notebook.propose({ canal: 'Water is deep.' }, 'Propose deep canal');
    expect(v1.versionNumber).toBe(1);
    expect(v1.baseRevision).toBe(revA);

    const revB = await notebook.publish({ canal: 'Water is tidal.' });
    const refusedV1 = await notebook.decide(v1, 'accepted');
    expect(refusedV1.status, refusedV1.raw).toBe(409);
    expect(refusedV1.body?.details).toMatchObject({
      reason: 'changed_page_conflict',
      pageIds: ['canal'],
    });
    expect(await notebook.holding('tidal')).toEqual(['canal']);
    expect(await notebook.holding('deep')).toEqual([]);

    // Ask the Knowledge Manager to revise the open Proposal onto revision B.
    let seenTask: Any;
    const refusal = playMaintenanceEdit(
      { canal: 'Water is navigable at high tide.' },
      (id, body) => page(id, body, cfg.ownerScope),
      'Revise canal for tidal head',
      (task) => {
        seenTask = task;
      }
    );
    const revised = ok(
      await notebook.call(
        cfg.maintainOp,
        {
          ...cfg.maintainBase,
          proposalId: v1.proposalId,
          instruction: 'Revise the canal Proposal against the current head.',
        },
        cfg.person.session
      )
    );
    if (refusal()) throw new Error(refusal());
    expect(revised).toMatchObject({
      outcome: 'review-required',
      proposalId: v1.proposalId,
      versionNumber: 2,
      notebookRevision: revB,
    });
    expect(seenTask.revisingProposal).toMatchObject({
      proposalId: v1.proposalId,
      versionNumber: 1,
      baseRevision: revA,
      changedPaths: ['canal.md'],
    });

    // Proposal read exposes version 2, previousVersion (v1), and previousBase (A) alongside B and v2.
    const preview = ok(
      await notebook.call(
        `${cfg.proposalOp}.read`,
        { ...cfg.proposalBase, proposalId: v1.proposalId, path: 'canal.md' },
        cfg.person.session
      )
    );
    expect(preview).toMatchObject({
      proposalId: v1.proposalId,
      versionNumber: 2,
      baseRevision: revB,
      candidateRevision: revised.candidateRevision,
      previousVersion: {
        versionNumber: 1,
        baseRevision: revA,
        candidateRevision: v1.candidateRevision,
      },
    });
    expect(preview.previousBase).toContain('Water is shallow.');
    expect(preview.before).toContain('Water is tidal.');
    expect(preview.after).toContain('Water is navigable at high tide.');

    // Superseded v1, another Proposal's revision, and a published commit are all refused.
    expect((await notebook.decide(v1, 'accepted')).status).toBe(409);
    const other = await notebook.propose({ reed: 'Tall reeds.' });
    expect(
      (await notebook.decide({ ...v1, candidateRevision: other.candidateRevision }, 'accepted'))
        .status
    ).toBe(409);
    expect((await notebook.decide({ ...v1, candidateRevision: revB }, 'accepted')).status).toBe(
      409
    );

    // Accepting v2 publishes it cleanly, and further revisions of a decided Proposal are refused.
    const v2 = await notebook.read(v1.proposalId);
    expect(v2.versionNumber).toBe(2);
    ok(await notebook.decide(v2, 'accepted'));
    expect(await notebook.holding('navigable')).toEqual(['canal']);

    const afterDecision = await notebook.call(
      cfg.maintainOp,
      {
        ...cfg.maintainBase,
        proposalId: v1.proposalId,
        instruction: 'Try revising an accepted Proposal.',
      },
      cfg.person.session
    );
    expect(afterDecision.status, afterDecision.raw).toBe(409);
    ok(await notebook.decide(other, 'rejected'));
  });

  it('records decidedRevision in application and admission Audit when accepted on a moved head', async () => {
    const notebook = notebooks[name];
    const cfg = scopeConfig();
    const seen = await notebook.propose({ lighthouse: 'Painted white with a red band.' });
    const headBeforeAccept = await notebook.publish({ buoy: 'Rings in the swell.' });
    const accepted = ok(await notebook.decide(seen, 'accepted'));
    const publishedRevision: string =
      accepted.notebookRevision ?? accepted.application.notebookRevision;
    expect(publishedRevision).not.toBe(seen.candidateRevision);
    if (name === 'Workspace Knowledge' || name === 'Memory') {
      expect(accepted.application).toMatchObject({
        notebookRevision: publishedRevision,
        decidedRevision: seen.candidateRevision,
      });
    }
    if (name === 'Memory') {
      // Memory has no server/workspace audit stream; verify the Memory owner head and persisted content directly.
      const listed = ok(await core.call('memory.list', {}, team.owner.session));
      expect(listed.notebookRevision).toBe(publishedRevision);
      expect(listed.pages.map((entry: { id: string }) => entry.id)).toEqual(
        expect.arrayContaining(['lighthouse', 'buoy'])
      );
    } else {
      const audits = ok(
        await core.call(cfg.auditOp!, cfg.auditInput!, cfg.auditCaller!)
      ).auditEvents;
      const admit = audits.find(
        (event: Any) =>
          event.action === 'knowledge.notebook.admit' &&
          event.notebookAdmission?.candidateRevision === publishedRevision
      );
      expect(admit?.notebookAdmission).toMatchObject({
        baseRevision: headBeforeAccept,
        candidateRevision: publishedRevision,
        decidedRevision: seen.candidateRevision,
      });
    }
  });

  it('accepts two Proposals adding separate pages from the same base with one decision each', async () => {
    const notebook = notebooks[name];
    const first = await notebook.propose({ northpier: 'Faces the northern strait.' });
    const second = await notebook.propose({ southpier: 'Faces the southern cove.' });
    expect(first.baseRevision).toBe(second.baseRevision);
    ok(await notebook.decide(first, 'accepted'));
    ok(await notebook.decide(second, 'accepted'));
    expect(await notebook.holding('northern')).toEqual(['northpier']);
    expect(await notebook.holding('southern')).toEqual(['southpier']);
  });

  it('retains external influence after a Proposal is accepted (A-KNW-23, A-KNW-24, A-KNW-25)', async () => {
    const notebook = notebooks[name];
    const proposed = await notebook.propose({
      kelp: 'Kelp forests grow along the western shelf.',
    });
    const accepted = ok(await notebook.decide(proposed, 'accepted'));
    const publishedRevision: string =
      accepted.notebookRevision ?? accepted.application.notebookRevision;

    if (name === 'Server Knowledge') {
      const repoPath = join(team.dataRoot, 'server', 'knowledge', 'notebook.git');
      const inspected = await new KnowledgeNotebook({
        repositoryPath: repoPath,
        selectedRevision: publishedRevision,
      }).inspectRevisionAsync(publishedRevision);
      expect(inspected.metadata.externallyInfluenced).toBe(true);
      return;
    }

    const threadId = ok(
      await core.call(
        'thread.create',
        { workspaceId: team.workspaceId, name: `Read ${name}`, visibility: 'private' },
        team.owner.session
      )
    ).id;
    const askTool = name === 'Memory' ? 'memory_ask' : 'knowledge_ask';
    let assistantStep = 0;
    provider.answer = (request) => {
      if (toolNames(request).includes('knowledge_result')) {
        const result = lastToolResult(request) as Any;
        if (result === undefined) {
          return { toolCalls: [{ name: 'knowledge_retrieval', arguments: { query: 'kelp' } }] };
        }
        if (result.selected) {
          return {
            toolCalls: [
              { name: 'knowledge_page_read', arguments: { pageId: result.selected[0].pageId } },
            ],
          };
        }
        return {
          toolCalls: [
            {
              name: 'knowledge_result',
              arguments: {
                answer: 'Kelp grows on the western shelf.',
                citationIds: [result.pageId],
                uncertainty: null,
              },
            },
          ],
        };
      }
      assistantStep += 1;
      if (assistantStep === 1) {
        return {
          toolCalls: [{ name: askTool, arguments: { question: 'Where does kelp grow?' } }],
        };
      }
      return { text: 'It grows along the western shelf.' };
    };
    const submitted = ok(
      await core.call(
        'conversation.submit',
        {
          workspaceId: team.workspaceId,
          threadId,
          targetRef: 'internal-role:assistant',
          input: 'Where does kelp grow?',
        },
        team.owner.session
      )
    );
    const turn = ok(
      await core.call(
        'turn.read',
        { workspaceId: team.workspaceId, threadId, turnId: submitted.turn.id },
        team.owner.session
      )
    );
    expect(turn.externallyInfluenced).toBe(true);
  });
});

describe('Proposal draft versions, daily upkeep, and Knowledge promises', () => {
  it('drafts ordered v2 via knowledge.proposal.draft with stable replay operationId and enforces A-KNW-7/8/9/10/13', async () => {
    const { workspaceId, owner } = team;
    const notebook = openNotebook(() => core, workspaceId, owner);
    const sharedThread = await notebook.thread('workspace');
    const sourceRef = await notebook.source(sharedThread);

    // Seed initial page A.
    const textA = notebook.text('signal', 'Signal fires at dusk.', [sourceRef]);
    ok(await notebook.create('signal', textA));
    const revA = await notebook.revision();

    // Direct knowledge.proposal.draft v1 + replay returns exact identical operationId.
    const draftV1Text = notebook.text('signal', 'Signal fires at twilight.', [sourceRef]);
    const draftV1ReqId = randomUUID();
    const draftV1Input = {
      workspaceId,
      baseRevision: revA,
      knowledgePageId: 'signal',
      canonicalPageBytes: draftV1Text,
      contentDigest: digestOf(draftV1Text),
      sourceReferences: [sourceRef],
      rationale: 'Draft v1 for signal',
      confidence: 0.7,
    };
    const firstV1 = ok(
      await core.call('knowledge.proposal.draft', draftV1Input, owner.session, draftV1ReqId)
    );
    const replayedV1 = ok(
      await core.call('knowledge.proposal.draft', draftV1Input, owner.session, draftV1ReqId)
    );
    expect(replayedV1.operationId).toBe(firstV1.operationId);
    expect(firstV1.proposal.versionNumber).toBe(1);

    // Move signal from A -> B, then draft v2 via knowledge.proposal.draft({ proposalId }).
    const textB = notebook.text('signal', 'Signal fires at sunset.', [sourceRef]);
    ok(
      await notebook.call('knowledge.notebook.update', {
        baseRevision: revA,
        changes: [{ path: 'signal.md', content: textB }],
        summary: 'Update signal to B',
      })
    );
    const revB = await notebook.revision();
    const draftV2Text = notebook.text('signal', 'Signal fires at dusk and sunset.', [sourceRef]);
    const v2Reply = ok(
      await core.call(
        'knowledge.proposal.draft',
        {
          workspaceId,
          proposalId: firstV1.proposal.id,
          baseRevision: revB,
          knowledgePageId: 'signal',
          canonicalPageBytes: draftV2Text,
          contentDigest: digestOf(draftV2Text),
          sourceReferences: [sourceRef],
          rationale: 'Draft v2 on head B',
          confidence: 0.8,
        },
        owner.session
      )
    );
    expect(v2Reply.proposal.id).toBe(firstV1.proposal.id);
    expect(v2Reply.proposal.versionNumber).toBe(2);

    const previewV2 = ok(
      await notebook.call('knowledge.proposal.read', {
        proposalId: firstV1.proposal.id,
        path: 'signal.md',
      })
    );
    expect(previewV2.previousVersion).toMatchObject({
      versionNumber: 1,
      baseRevision: revA,
      candidateRevision: firstV1.proposal.candidateRevision,
    });
    expect(previewV2.previousBase).toContain('Signal fires at dusk.');
    expect(previewV2.before).toContain('Signal fires at sunset.');
    expect(previewV2.after).toContain('Signal fires at dusk and sunset.');

    // Unknown proposalId -> 404; unpublished baseRevision -> 409.
    const missingProposal = await core.call(
      'knowledge.proposal.draft',
      {
        ...draftV1Input,
        proposalId: `kp_${'f'.repeat(64)}`,
        baseRevision: revB,
        canonicalPageBytes: draftV2Text,
        contentDigest: digestOf(draftV2Text),
      },
      owner.session
    );
    expect(missingProposal.status, missingProposal.raw).toBe(404);
    const unpublishedBase = await core.call(
      'knowledge.proposal.draft',
      {
        ...draftV1Input,
        baseRevision: firstV1.proposal.candidateRevision,
      },
      owner.session
    );
    expect(unpublishedBase.status, unpublishedBase.raw).toBe(409);

    // Accept v2 -> review state is accepted; drafting v3 after acceptance -> 409.
    ok(await notebook.accept(previewV2));
    const afterAcceptV3 = await core.call(
      'knowledge.proposal.draft',
      {
        workspaceId,
        proposalId: firstV1.proposal.id,
        baseRevision: await notebook.revision(),
        knowledgePageId: 'signal',
        canonicalPageBytes: textA,
        contentDigest: digestOf(textA),
        sourceReferences: [sourceRef],
        rationale: 'Too late',
        confidence: 0.8,
      },
      owner.session
    );
    expect(afterAcceptV3.status, afterAcceptV3.raw).toBe(409);

    // A-KNW-9 / A-KNW-10: a direct edit by a person replaces the accepted review state with user-authored.
    const acceptedStored = (await notebook.list()).find(({ id }) => id === 'signal')!;
    const parsedAccepted = parseOkfDocument({ path: 'signal.md', content: acceptedStored.content });
    expect(parsedAccepted.ok).toBe(true);
    expect(stringFrontmatterField(parsedAccepted.document!, 'x-openkit-review-state')).toBe(
      'accepted'
    );
    ok(
      await notebook.call('knowledge.notebook.update', {
        baseRevision: await notebook.revision(),
        changes: [
          {
            path: 'signal.md',
            content: acceptedStored.content.replace('dusk and sunset', 'every evening'),
          },
        ],
        summary: 'Direct human edit',
      })
    );
    const editedStored = (await notebook.list()).find(({ id }) => id === 'signal')!;
    const parsedEdited = parseOkfDocument({ path: 'signal.md', content: editedStored.content });
    expect(stringFrontmatterField(parsedEdited.document!, 'x-openkit-review-state')).toBe(
      'user-authored'
    );

    // A-KNW-7: repeating a statement in maintenance does not auto-promote draft status or confidence.
    const draftPage = notebook
      .text('rumour', 'A shoal shifted near the cape.', [sourceRef])
      .replace('status: "stable"', 'status: "draft"')
      .replace('type: "KnowledgePage"', 'type: "KnowledgePage"\nconfidence: 0.4');
    ok(await notebook.create('rumour', draftPage));
    const beforeRumour = (await notebook.list()).find(({ id }) => id === 'rumour')!;
    const beforeParsedRumour = parseOkfDocument({
      path: 'rumour.md',
      content: beforeRumour.content,
    });
    expect(beforeParsedRumour.document?.frontmatter.status).toBe('draft');
    expect(beforeParsedRumour.document?.frontmatter.confidence).toBe(0.4);
    const repeatTell = playMaintenanceEdit(
      {},
      (id, body) => page(id, body, { kind: 'workspace', workspaceId }),
      'Statement already noted.'
    );
    provider.answer = () => ({
      toolCalls: [{ name: 'knowledge_notebook_update', arguments: { summary: 'No change.' } }],
    });
    ok(
      await core.call(
        'knowledge.tell',
        { workspaceId, content: 'A shoal shifted near the cape.' },
        owner.session
      )
    );
    expect(repeatTell()).toBeUndefined();
    const afterRumour = (await notebook.list()).find(({ id }) => id === 'rumour')!;
    expect(afterRumour.content).toBe(beforeRumour.content);
    const parsedRumour = parseOkfDocument({ path: 'rumour.md', content: afterRumour.content });
    expect(parsedRumour.document?.frontmatter.status).toBe('draft');
    expect(parsedRumour.document?.frontmatter.confidence).toBe(0.4);

    // A-KNW-8: workspace-only conversation Turns and standalone Knowledge Manager Turns do not count as completed Worker proof.
    const msgTurnId: string = ok(
      await core.call(
        'thread.message-append',
        { workspaceId, threadId: sharedThread, text: 'Notes from a regular conversation.' },
        owner.session
      )
    ).turnId;
    const turnRef = `turn:${msgTurnId}`;
    const workBytes = notebook.text('claim-from-chat', 'Not a Worker output.', [turnRef]);
    const unprovedDraft = ok(
      await core.call(
        'knowledge.proposal.draft',
        {
          workspaceId,
          baseRevision: await notebook.revision(),
          knowledgePageId: 'claim-from-chat',
          canonicalPageBytes: workBytes,
          contentDigest: digestOf(workBytes),
          sourceReferences: [turnRef],
          rationale: 'Cites a workspace-only conversation turn',
          confidence: 0.5,
        },
        owner.session
      )
    );
    expect(unprovedDraft.validation.generatedFromCompletedWorkHistory).toBe(false);

    // A-KNW-13: a maintenance run's own Turn does not appear as a learning input to the next run.
    let secondTask: Any;
    provider.answer = (request) => {
      secondTask = maintenanceTask(request);
      return {
        toolCalls: [{ name: 'knowledge_notebook_update', arguments: { summary: 'No changes.' } }],
      };
    };
    const firstRun = ok(
      await core.call(
        'knowledge.maintain',
        { workspaceId, instruction: 'First maintenance pass.' },
        owner.session
      )
    );
    const maintenanceTurnRef = `turn:${firstRun.turnId}`;
    const maintenanceWorkBytes = notebook.text(
      'claim-from-maintenance',
      'Not a Worker output either.',
      [maintenanceTurnRef]
    );
    const maintenanceUnprovedDraft = ok(
      await core.call(
        'knowledge.proposal.draft',
        {
          workspaceId,
          baseRevision: await notebook.revision(),
          knowledgePageId: 'claim-from-maintenance',
          canonicalPageBytes: maintenanceWorkBytes,
          contentDigest: digestOf(maintenanceWorkBytes),
          sourceReferences: [maintenanceTurnRef],
          rationale: 'Cites a standalone Knowledge maintenance turn',
          confidence: 0.5,
        },
        owner.session
      )
    );
    expect(maintenanceUnprovedDraft.validation.generatedFromCompletedWorkHistory).toBe(false);
    ok(
      await core.call(
        'knowledge.maintain',
        { workspaceId, instruction: 'Second maintenance pass.' },
        owner.session
      )
    );
    const serializedSecondTask = JSON.stringify(secondTask);
    expect(serializedSecondTask).not.toContain(firstRun.turnId);
    expect(secondTask.sources).toEqual([]);
    expect(secondTask.changedByPeopleSinceLastRun).toEqual({ changed: [], deleted: [] });
  });

  it('daily scheduled maintenance revises an open Proposal whose page moved on head', async () => {
    const root = await copyRoot(team.dataRoot);
    const wsKey = {
      scopeKind: 'workspace' as const,
      ownerId: team.workspaceId,
      kind: 'workspace.settings',
      instanceId: 'default',
    };
    const setSchedule = async (at: Core, enabled: boolean) => {
      const admin = await openSession(at, 'administrator');
      const current = await readStandingConfig(at, admin.session, wsKey);
      const doc = current.document ?? { schemaVersion: 2 };
      await applyStandingConfig(
        at,
        admin.session,
        wsKey,
        {
          ...doc,
          knowledgeMaintenance: {
            enabled: false,
            schedule: { enabled },
            reviewRequiredPageIds: [],
          },
        },
        current,
        enabled
          ? 'Enable daily knowledge maintenance schedule.'
          : 'Disable daily knowledge maintenance schedule.'
      );
    };

    // Seed an open stale Proposal on the copied Data Root before starting the scheduled Core.
    let scheduledCore: Core | null = null;
    try {
      scheduledCore = await startCore({ dataRoot: root, mode: 'server', identified: true });
      await setSchedule(scheduledCore, false);
      const owner = await openSession(scheduledCore, 'owner');
      const ws = openNotebook(() => scheduledCore!, team.workspaceId, owner);
      const thread = await ws.thread('workspace');
      const src = await ws.source(thread);
      ok(await ws.create('jetty', ws.text('jetty', 'Built of pine.', [src])));
      const revA = await ws.revision();
      const v1Id: string = ok(
        await ws.propose('jetty', ws.text('jetty', 'Built of oak.', [src]), [src])
      ).proposal.id;
      ok(
        await ws.call('knowledge.notebook.update', {
          baseRevision: revA,
          changes: [{ path: 'jetty.md', content: ws.text('jetty', 'Built of cedar.', [src]) }],
          summary: 'Move jetty to cedar',
        })
      );
      await setSchedule(scheduledCore, true);
      await scheduledCore.stop();

      // Restart Core with daily schedule enabled; stub model handles both daily pass and stale Proposal v2.
      const revisedPages = new Set<string>();
      provider.answer = (request) => {
        const task = maintenanceTask(request);
        if (!task.revisingProposal) {
          return {
            toolCalls: [
              { name: 'knowledge_notebook_update', arguments: { summary: 'Daily pass complete.' } },
            ],
          };
        }
        const propId: string = task.revisingProposal.proposalId;
        const result = lastToolResult(request) as Any;
        if (result === undefined) {
          const jettyEntry = task.pages.find((entry: Any) => entry.path === 'jetty.md');
          return {
            toolCalls: [{ name: 'knowledge_page_read', arguments: { pageId: jettyEntry.pageId } }],
          };
        }
        if (!revisedPages.has(propId)) {
          revisedPages.add(propId);
          return {
            toolCalls: [
              {
                name: 'knowledge_notebook_edit',
                arguments: {
                  changes: [
                    {
                      path: 'jetty.md',
                      content: page(
                        'jetty',
                        'Built of cedar and oak.',
                        { kind: 'workspace', workspaceId: team.workspaceId },
                        [src]
                      ),
                    },
                  ],
                },
              },
            ],
          };
        }
        return {
          toolCalls: [
            {
              name: 'knowledge_notebook_update',
              arguments: { summary: 'Revised stale jetty Proposal for cedar head.' },
            },
          ],
        };
      };
      scheduledCore = await startCore({ dataRoot: root, mode: 'server', identified: true });
      const ownerAfter = await openSession(scheduledCore, 'owner');
      const wsAfter = openNotebook(() => scheduledCore!, team.workspaceId, ownerAfter);
      await expect
        .poll(
          async () => {
            const read = await wsAfter.call('knowledge.proposal.read', {
              proposalId: v1Id,
              path: 'jetty.md',
            });
            return read.status === 200 ? read.body.versionNumber : 0;
          },
          { timeout: 60_000 }
        )
        .toBe(2);
      const previewV2 = ok(
        await wsAfter.call('knowledge.proposal.read', { proposalId: v1Id, path: 'jetty.md' })
      );
      expect(previewV2.previousBase).toContain('Built of pine.');
      expect(previewV2.before).toContain('Built of cedar.');
      expect(previewV2.after).toContain('Built of cedar and oak.');
    } finally {
      if (scheduledCore) await scheduledCore.stop();
    }
  }, 120_000);

  it('marks a revising maintenance Turn as externally influenced when the notebook is clean (A-KNW-23) and gives clear refusal texts', async () => {
    const { owner } = team;
    const workspaceId: string = ok(
      await core.call('workspace.create', { name: 'Clean influence check' }, owner.session)
    ).id;
    const notebook = openNotebook(() => core, workspaceId, owner);
    const sharedThread = await notebook.thread('workspace');
    const sourceRef = await notebook.source(sharedThread);

    // Seed a human-authored page so the published notebook head has externallyInfluenced === false.
    const seedText = notebook.text('lantern', 'Lantern burns oil.', [sourceRef]);
    ok(await notebook.create('lantern', seedText));
    const revA = await notebook.revision();
    const repoPath = join(team.dataRoot, 'workspaces', workspaceId, 'knowledge', 'notebook.git');
    const headInfo = await new KnowledgeNotebook({
      repositoryPath: repoPath,
      selectedRevision: revA,
    }).inspectRevisionAsync(revA);
    expect(headInfo.metadata.externallyInfluenced).toBe(false);

    // The Knowledge Manager drafts Proposal v1 (externallyInfluenced === true on the Proposal commit).
    const v1Refusal = playMaintenanceEdit(
      { lantern: 'Lantern burns kerosene.' },
      (id, body) => page(id, body, { kind: 'workspace', workspaceId }, [sourceRef]),
      'Update fuel'
    );
    const v1Draft = ok(
      await notebook.call('knowledge.maintain', {
        instruction: 'Propose kerosene for the lantern.',
      })
    );
    if (v1Refusal()) throw new Error(v1Refusal());
    const v1Info = await new KnowledgeNotebook({
      repositoryPath: repoPath,
      selectedRevision: revA,
    }).inspectRevisionAsync(v1Draft.candidateRevision);
    expect(v1Info.metadata.externallyInfluenced).toBe(true);

    // Revising v1 on the still-clean notebook with zero tool calls must still mark the Turn
    // externallyInfluenced solely because it received the externally influenced Proposal (A-KNW-23).
    provider.answer = () => ({ text: 'No edit needed right now.' });
    const checked = ok(
      await notebook.call('knowledge.maintain', {
        proposalId: v1Draft.proposalId,
        instruction: 'Check the lantern Proposal.',
      })
    );
    const revisingTurn = ok(
      await core.call(
        'turn.read',
        { workspaceId, threadId: checked.threadId, turnId: checked.turnId },
        owner.session
      )
    );
    expect(revisingTurn.externallyInfluenced).toBe(true);

    // Moving lantern on head makes a stale edit fail with actionable conflict guidance.
    const movedText = notebook.text('lantern', 'Lantern burns beeswax.', [sourceRef]);
    ok(await notebook.update('lantern', movedText));
    const staleUpdate = await notebook.call('knowledge.notebook.update', {
      baseRevision: revA,
      changes: [
        {
          path: 'lantern.md',
          content: notebook.text('lantern', 'Lantern burns tallow.', [sourceRef]),
        },
      ],
      summary: 'Stale edit',
    });
    expect(staleUpdate).toMatchObject({
      status: 409,
      body: {
        code: 'conflict',
        details: { reason: 'changed_page_conflict', pageIds: ['lantern'] },
      },
    });
    expect(staleUpdate.body.message).toMatch(/updated.*newest revision/i);

    // Deciding the Proposal makes any further draft revision state that it is already decided.
    ok(
      await notebook.call('knowledge.proposal.decide', {
        proposalId: v1Draft.proposalId,
        candidateRevision: v1Draft.candidateRevision,
        decision: 'rejected',
      })
    );
    const afterDecided = await notebook.call('knowledge.proposal.draft', {
      proposalId: v1Draft.proposalId,
      baseRevision: await notebook.revision(),
      knowledgePageId: 'lantern',
      canonicalPageBytes: movedText,
      contentDigest: digestOf(movedText),
      sourceReferences: [sourceRef],
      rationale: 'Late revision',
      confidence: 0.5,
    });
    expect(afterDecided).toMatchObject({
      status: 409,
      body: { code: 'conflict' },
    });
    expect(afterDecided.body.message).toMatch(/already decided/i);
    expect(afterDecided.body.message).not.toBe(staleUpdate.body.message);
  });
});
