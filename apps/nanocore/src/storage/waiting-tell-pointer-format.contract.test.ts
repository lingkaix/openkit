// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { prepareAuditEvent, readTellEvents, recordWorkspaceAuditEvent } from '../audit-events.js';
import { notebookAuditEventId } from '../knowledge/knowledge-records.js';
import { workspaceNotebookStorageOperations } from '../knowledge/knowledge-storage-operations.js';
import { KnowledgeNotebook } from '../knowledge/notebook.js';
import { readHeadOffMain } from '../knowledge/workspace-knowledge-service.js';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import { type Core, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import {
  configureModelProvider,
  type ModelProvider,
  type ModelRequest,
  startModelProvider,
  toolNames,
} from '../test-support/model-provider-stub.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import { CORE_CALLER } from './storage-caller.js';
import { workspaceTarget } from './workspace-target.js';

// biome-ignore lint/suspicious/noExplicitAny: Model requests are read by documented keys.
type Any = any;

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;

const start = () => startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });

const maintenanceTaskOf = (request: ModelRequest): Any | null => {
  const texts = (request.body?.messages ?? []).flatMap((entry: Any) =>
    typeof entry.content === 'string'
      ? [entry.content]
      : Array.isArray(entry.content)
        ? entry.content.map((part: Any) => part.text ?? '')
        : []
  );
  const raw = texts.find((text: string) => text.startsWith('{"task":"maintenance"'));
  return raw ? JSON.parse(raw) : null;
};

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await start();
  await configureModelProvider(core, team.administrator.session, provider);
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

it('reads a literal stored waiting-tell Source pointer (captureChannel knowledge.tell + JSON reference list body) and delivers its reference to maintenance while keeping edited non-JSON bodies safe', async () => {
  const { workspaceId, owner } = team;

  // Register one ordinary Source (`captureChannel: knowledge.source.register`) that MUST NOT be
  // treated as a waiting tell, and establish the Workspace maintenance Thread.
  const refSource = ok(
    await core.call(
      'knowledge.source.register',
      {
        workspaceId,
        kind: 'document',
        title: 'Referenced baseline spec',
        content: 'Baseline reference document text.',
      },
      owner.session
    )
  ).source as { id: string; contentDigest: string };
  const expectedRef = `source:${refSource.id}@${refSource.contentDigest}`;

  // Run one initial maintenance pass so the Workspace maintenance Thread exists.
  provider.answer = (request) => {
    if (toolNames(request).includes('knowledge_notebook_update')) {
      return {
        toolCalls: [
          { name: 'knowledge_notebook_update', arguments: { summary: 'No-op baseline.' } },
        ],
      };
    }
    return { text: 'Done.' };
  };
  const { threadId: maintenanceThreadId, turnId: baselineTurnId } = ok(
    await core.call(
      'knowledge.maintain',
      { workspaceId, instruction: 'Initialize maintenance thread.' },
      owner.session
    )
  ) as { threadId: string; turnId: string };

  // Stop Core and write THREE literal OKF 0.3 Source pointer files directly (NOT produced by
  // serializeSourcePointer): one local tell with captureChannel knowledge.tell and a JSON
  // reference array body, one local tell whose body was edited to non-JSON prose, and one
  // imported-shape pointer with captureChannel knowledge.tell and originatingThreadId: null
  // (which MUST stay ordinary material and never wait or fail waitingTells without Audit).
  await core.stop();
  const waitingTellId = allocateEntityId('ks');
  const editedTellId = allocateEntityId('ks');
  const importedTellId = allocateEntityId('ks');
  const waitingText = 'Literal stored waiting tell text.';
  const editedText = 'Literal stored tell text after body edit.';
  const importedText = 'Literal imported pointer text with no local thread.';
  try {
    const ownerScope = { kind: 'workspace' as const, workspaceId };
    const [registerAudit] = await readTellEvents(team.dataRoot, ownerScope, [refSource.id]);
    expect(registerAudit?.authentication?.credentialKind).toBe('session');
    expect(typeof registerAudit?.authentication?.credentialId).toBe('string');
    const { head } = await readHeadOffMain(team.dataRoot, workspaceId, CORE_CALLER);
    expect(head).not.toBeNull();
    const knowledgeBaseId = head!.knowledgeBaseId;
    const baseRevision = head!.notebookCommit;
    const workspaceRoot = join(team.dataRoot, 'workspaces', workspaceId);
    const rawRoot = join(workspaceRoot, 'knowledge', 'raw');

    const writeRaw = async (sourceId: string, body: string) => {
      const relPath = `sources/${sourceId}/original`;
      const fullPath = join(rawRoot, relPath);
      await mkdir(join(rawRoot, 'sources', sourceId), { recursive: true });
      await writeFile(fullPath, body, 'utf8');
      const digest = `sha256:${createHash('sha256').update(body, 'utf8').digest('hex')}`;
      return { relPath, byteLength: Buffer.byteLength(body, 'utf8'), digest };
    };
    const waitingRaw = await writeRaw(waitingTellId, waitingText);
    const editedRaw = await writeRaw(editedTellId, editedText);
    const importedRaw = await writeRaw(importedTellId, importedText);

    const literalPointer = (
      title: string,
      capturedAt: string,
      raw: { relPath: string; byteLength: number; digest: string },
      originatingThreadId: string | null,
      markdownBody: string
    ) => `---
type: SourceSummary
title: ${title}
status: stable
sources: []
generated:
  by: process:openkit
  at: "${capturedAt}"
x-openkit-schema-version: openkit-scope-knowledge-schema-v2
x-openkit-scope:
  kind: workspace
  workspaceId: "${workspaceId}"
x-openkit-required-features:
  - openkit.knowledge-owner-scope.v1
  - openkit.knowledge-git-notebook.v1
x-openkit-review-state: user-authored
x-openkit-sensitivity: internal
x-openkit-freshness: unknown
x-openkit-source:
  contentRef:
    knowledgeBaseId: "${knowledgeBaseId}"
    contentDigest: "${raw.digest}"
    range: null
    availability: available
    locator:
      ownerScope:
        kind: workspace
        workspaceId: "${workspaceId}"
      mount: managed
      path: "${raw.relPath}"
  byteLength: ${raw.byteLength}
  mediaType: text/plain
  sourceKind: document
  uri: null
  capturedAt: "${capturedAt}"
  captureChannel: knowledge.tell
  originatingThreadId: ${originatingThreadId ? `"${originatingThreadId}"` : 'null'}
  originatingTurnId: null
  originatingFileId: null
---
${markdownBody}
`;

    const waitingPointerText = literalPointer(
      'Literal waiting tell',
      '2026-12-26T00:01:00.000Z',
      waitingRaw,
      maintenanceThreadId,
      `["${expectedRef}"]`
    );
    const editedPointerText = literalPointer(
      'Literal edited tell',
      '2026-12-26T00:02:00.000Z',
      editedRaw,
      maintenanceThreadId,
      'Human note replacing the JSON list.'
    );
    const importedPointerText = literalPointer(
      'Literal imported pointer',
      '2026-12-26T00:03:00.000Z',
      importedRaw,
      null,
      `["${expectedRef}"]`
    );

    const notebook = new KnowledgeNotebook({
      repositoryPath: join(workspaceRoot, 'knowledge', 'notebook.git'),
      selectedRevision: baseRevision,
    });
    const reqId = randomUUID();
    const actor = { kind: 'user' as const, id: owner.userId };
    const authority = {
      kind: 'direct' as const,
      instructionReference: `knowledge.source.register:${reqId}`,
    };
    const semanticInput = { workspaceId, sourceId: waitingTellId };
    const inputDigest = `sha256:${sha256CanonicalJson(semanticInput)}`;
    const candidateRevision = await notebook.prepareSourcePointersAsync({
      baseRevision,
      changes: {
        [waitingTellId]: waitingPointerText,
        [editedTellId]: editedPointerText,
        [importedTellId]: importedPointerText,
      },
      metadata: {
        summary: 'Seed literal waiting-tell pointers',
        changeRequest: { requestId: reqId, inputDigest },
        producer: actor,
        authority,
        sourceReferences: [],
        externallyInfluenced: false,
      },
    });
    const nextHead = { ...head!, notebookCommit: candidateRevision };
    const evidence = {
      ownerScope,
      requestId: reqId,
      inputDigest,
      baseRevision,
      candidateRevision,
      producer: actor,
      authority,
      sourceReferences: [],
    };
    const resource = `knowledge-source:${waitingTellId}`;
    const audits = (['knowledge.notebook.admit', 'knowledge.source.register'] as const).map(
      (action) =>
        prepareAuditEvent({
          auditEventId: notebookAuditEventId({
            ownerScope,
            action,
            resource,
            actor,
            requestId: reqId,
          }),
          workspaceId,
          requestId: reqId,
          actor,
          authentication: registerAudit!.authentication,
          category: 'knowledge',
          action,
          resource,
          outcome: 'succeeded',
          summary: 'Seeded literal waiting tell source.',
          notebookAdmission: evidence,
        })
    );
    const target = await workspaceTarget(team.dataRoot, workspaceId, { access: 'write' });
    await getCoreStorageClient(team.dataRoot).write(
      target,
      workspaceNotebookStorageOperations.ops.publish,
      {
        workspaceId,
        caller: CORE_CALLER,
        requestId: reqId,
        actor,
        commandName: 'knowledge.source.register',
        responseKind: 'knowledge_source',
        responseId: waitingTellId,
        sourceId: waitingTellId,
        committedRevision: candidateRevision,
        authority,
        originatingThreadId: null,
        originatingTurnId: null,
        expectedHead: head!,
        nextHead,
        semanticInput,
        audits,
      }
    );
    await notebook.syncPublishedRefAsync(candidateRevision);
    // Each has the record of its teller, so only the missing Thread excludes the imported one.
    for (const sourceId of [editedTellId, importedTellId]) {
      await recordWorkspaceAuditEvent(team.dataRoot, {
        workspaceId,
        actor,
        authentication: registerAudit!.authentication,
        action: 'knowledge.source.register',
        resource: `knowledge-source:${sourceId}`,
        outcome: 'succeeded',
        summary: 'Seeded literal tell source.',
      });
    }
  } finally {
    await shutdownAllCoreStorageClients();
  }

  // Core can resume waiting tells as soon as it starts. Hold only that delivery so we
  // can see which Turn owns the maintenance Thread if the explicit request loses.
  const delivery = Promise.withResolvers<Any>();
  const release = Promise.withResolvers<void>();
  provider.answer = async (request) => {
    const task = maintenanceTaskOf(request);
    if (task?.information !== undefined) {
      delivery.resolve(task);
      await release.promise;
    }
    return {
      toolCalls: [
        {
          name: 'knowledge_notebook_update',
          arguments: { summary: 'Acknowledged waiting tells.' },
        },
      ],
    };
  };

  let followTask: Any;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    core = await start();
    const reply = await core.call(
      'knowledge.maintain',
      { workspaceId, instruction: 'Trigger follow-up of literal tells.' },
      owner.session
    );
    if (reply.status === 409) {
      expect(reply.body.code).toBe('thread_busy');
      const { runs } = ok(
        await core.call(
          'thread.timeline',
          { workspaceId, threadId: maintenanceThreadId, view: 'runs' },
          owner.session
        )
      );
      const competing = runs.filter((run: { id: string }) => run.id !== baselineTurnId);
      expect(competing).toMatchObject([{ agentId: 'knowledge-manager' }]);
      expect(['queued', 'running']).toContain(competing[0].status);
    } else {
      expect(ok(reply)).toMatchObject({ threadId: maintenanceThreadId, outcome: 'no-change' });
    }
    deadline = setTimeout(
      () => delivery.reject(new Error('Timed out waiting for follow-up maintenance run.')),
      15_000
    );
    followTask = await delivery.promise;
  } finally {
    clearTimeout(deadline);
    release.resolve();
  }

  const entries = Array.isArray(followTask.information)
    ? (followTask.information as Array<{
        reference: string;
        content: string;
        references: string[];
      }>)
    : ([followTask.information] as Array<{
        reference: string;
        content: string;
        references: string[];
      }>);

  // Ordinary captureChannel=knowledge.source.register Source and imported-shape pointer without
  // originatingThreadId MUST NOT appear in waiting tells.
  expect(entries.some((entry) => entry.reference.startsWith(`source:${refSource.id}@`))).toBe(
    false
  );
  expect(entries.some((entry) => entry.reference.startsWith(`source:${importedTellId}@`))).toBe(
    false
  );

  // Literal waiting-tell pointer delivers both verified raw text and its JSON-list reference.
  const waitingEntry = entries.find((entry) =>
    entry.reference.startsWith(`source:${waitingTellId}@`)
  );
  expect(waitingEntry).toMatchObject({
    content: waitingText,
    references: [expectedRef],
  });
  expect(followTask.sources).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        sourceId: refSource.id,
        reference: expectedRef,
        isAvailable: true,
      }),
    ])
  );

  // Edited non-JSON pointer body loses references without losing the verified raw Source text.
  const editedEntry = entries.find((entry) =>
    entry.reference.startsWith(`source:${editedTellId}@`)
  );
  expect(editedEntry).toMatchObject({
    content: editedText,
    references: [],
  });
});
