// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CONVERSATION_FILE_MEDIA_TYPE } from '@openkit/app-api-schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  applyStandingConfig,
  type Core,
  disposeCores,
  ok,
  type Person,
  readStandingConfig,
  removeMember,
  startCore,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  openWorkers,
  seedWorkers,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import { page } from '../test-support/workspace-content.js';

/*
 * Contract proof for m7-files-1227 (A-POL-39/75, A-IDN-22): a Worker may read files sent in its
 * own current message only while the triggering person remains authorized for the Thread, lifting
 * only the Agent's restriction on that Thread while keeping person loss, Thread Material, other
 * Threads/Turns, and digest verification strictly enforced.
 */

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  const { dataRoot, administrator, workspaceId } = seed.team;
  await arrangeConversationPolicy(dataRoot, administrator.userId);
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const settingsKey = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  };
  const settings = await readStandingConfig(core, administrator.session, settingsKey);
  if (!settings.currentRevisionId || !settings.document) {
    throw new Error('Expected selected Workspace settings.');
  }
  await applyStandingConfig(
    core,
    administrator.session,
    settingsKey,
    { ...settings.document, defaultAgentId: WORKER_AGENT },
    settings,
    'Keep the shipped Worker Agent as the Workspace default.'
  );
  await core.stop();
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const sha = (bytes: Uint8Array | string) =>
  `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

// biome-ignore lint/suspicious/noExplicitAny: test helper reads structured API responses.
type Call = (operation: string, input: object, by?: Person) => Promise<any>;

async function submitMessageWithFiles(
  core: Core,
  person: Person,
  workspaceId: string,
  threadId: string,
  files: readonly { readonly name: string; readonly bytes: Buffer }[]
) {
  const requestId = randomUUID();
  const message = Buffer.from(
    JSON.stringify({
      workspaceId,
      threadId,
      targetRef: 'new-task-worker',
      input: 'Inspect the attached file.',
      fileHandoffConfirmed: true,
      requestId,
      fileInputs: files.map((file) => ({
        name: file.name,
        mediaType: 'text/plain',
        sizeBytes: file.bytes.byteLength,
        contentDigest: sha(file.bytes),
      })),
    })
  );
  const length = Buffer.alloc(4);
  length.writeUInt32BE(message.byteLength);
  const reply = await core.request(
    '/api/app/operations/conversation.submit',
    {
      headers: {
        'content-type': CONVERSATION_FILE_MEDIA_TYPE,
        'x-openkit-request-id': requestId,
      },
      body: Buffer.concat([length, message, ...files.map((file) => file.bytes)]),
    },
    person.session
  );
  return ok(reply) as { turn: { id: string; threadId: string } };
}

function submitMessageWithFile(
  core: Core,
  person: Person,
  workspaceId: string,
  threadId: string,
  file: { readonly name: string; readonly bytes: Buffer }
) {
  return submitMessageWithFiles(core, person, workspaceId, threadId, [file]);
}

async function packageIndex(core: Core, worker: WorkerTurn) {
  const { workspaceId } = seed.team;
  const { threadId, turnId } = worker.lineage;
  const path = join(
    core.dataRoot,
    'workspaces',
    workspaceId,
    'threads',
    threadId,
    'turns',
    turnId,
    'context-package',
    'package.json'
  );
  return JSON.parse(await readFile(path, 'utf8')) as {
    sourceFiles: readonly { name: string; packagePath: string }[];
    materialSelections: readonly { packagePath: string }[];
    knowledgeSelections: readonly { knowledgePageId?: string; packagePath?: string }[];
  };
}

async function readWorkSource(worker: WorkerTurn, path: string) {
  const reply = await worker.tool('openkit-work', 'work_source_read', { path });
  accepted(reply);
  const line = reply.text.split('\n').find((one) => one.startsWith('data:'));
  return JSON.parse(line?.slice('data:'.length) ?? reply.text).result as {
    isError?: boolean;
    structuredContent: Record<string, unknown> & { code?: string; text?: string };
  };
}

describe('Worker current-message file access boundaries (m7-files-1227, A-POL-39/75, A-IDN-22)', () => {
  it('refuses current-message files as soon as the person loses Workspace membership or Thread access', async () => {
    const { owner, member, workspaceId } = seed.team;

    // 1. Person loses Workspace membership after submitting the current-message file.
    {
      const { core, host } = await openWorkers(seed);
      host.worker = (turn) => turn.start();
      const call: Call = async (operation, input, by = member) =>
        ok(await core.call(operation, { workspaceId, ...input }, by.session, randomUUID()));
      const { id: parentThreadId } = await call('thread.create', {
        name: 'Member current file',
        visibility: 'workspace',
      });
      const content = Buffer.from('CURRENT-FILE-MEMBER-SECRET-101\n', 'utf8');
      const { turn } = await submitMessageWithFile(core, member, workspaceId, parentThreadId, {
        name: 'brief.txt',
        bytes: content,
      });
      const worker = await workerTurn(host, {
        workspaceId,
        threadId: turn.threadId,
        turnId: turn.id,
      });
      const pkg = await packageIndex(core, worker);
      const filePath = pkg.sourceFiles.find((s) => s.name === 'brief.txt')?.packagePath;
      expect(filePath).toBeTruthy();

      const before = await readWorkSource(worker, filePath!);
      expect(before.isError).not.toBe(true);
      expect(before.structuredContent.text).toContain('CURRENT-FILE-MEMBER-SECRET-101');

      await removeMember(core, workspaceId, owner, member);
      const after = await worker.tool('openkit-work', 'work_source_read', { path: filePath! });
      expect(after.status !== 200 || after.text.includes('"isError":true')).toBe(true);
      expect(after.text).not.toContain('CURRENT-FILE-MEMBER-SECRET-101');
    }

    // 2. Person loses access to the Thread via Thread Policy even while the Agent stays allowed.
    {
      const { core, host } = await openWorkers(seed);
      host.worker = (turn) => turn.start();
      const call: Call = async (operation, input, by = member) =>
        ok(await core.call(operation, { workspaceId, ...input }, by.session, randomUUID()));
      const { id: parentThreadId } = await call('thread.create', {
        name: 'Member Thread loss',
        visibility: 'workspace',
      });
      const content = Buffer.from('CURRENT-FILE-THREAD-LOSS-202\n', 'utf8');
      const { turn } = await submitMessageWithFile(core, member, workspaceId, parentThreadId, {
        name: 'memo.txt',
        bytes: content,
      });
      const worker = await workerTurn(host, {
        workspaceId,
        threadId: turn.threadId,
        turnId: turn.id,
      });
      const pkg = await packageIndex(core, worker);
      const filePath = pkg.sourceFiles.find((s) => s.name === 'memo.txt')?.packagePath;
      expect(filePath).toBeTruthy();

      const before = await readWorkSource(worker, filePath!);
      expect(before.structuredContent.text).toContain('CURRENT-FILE-THREAD-LOSS-202');

      const actions = [
        'turn.run',
        'runtime.launch',
        'workspace.read',
        'workspace.write',
        'llm.gateway.use',
      ];
      await restrictThread(core, workspaceId, owner, {
        target: turn.threadId,
        readers: [member],
        actions,
        agent: { agentId: WORKER_AGENT, actions: ['thread.read', ...actions] },
      });

      const after = await worker.tool('openkit-work', 'work_source_read', { path: filePath! });
      expect(after.status !== 200 || after.text.includes('"isError":true')).toBe(true);
      expect(after.text).not.toContain('CURRENT-FILE-THREAD-LOSS-202');
    }
  });

  it('allows current-message file under an Agent-closed parent boundary while refusing other-Turn paths, tampered digests, and parent-boundary person loss', async () => {
    const { owner, member, workspaceId } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.worker = (turn) => turn.start();
    const call: Call = async (operation, input, by = owner) =>
      ok(await core.call(operation, { workspaceId, ...input }, by.session, randomUUID()));

    const { id: parentThreadId } = await call('thread.create', {
      name: 'Restricted parent',
      visibility: 'workspace',
    });

    // Submit an earlier Turn with two files in the same parent Thread so ordinal 1 has a distinct path.
    const earlier = await submitMessageWithFiles(core, member, workspaceId, parentThreadId, [
      { name: 'earlier-0.txt', bytes: Buffer.from('EARLIER-TURN-0-SECRET-404\n', 'utf8') },
      { name: 'earlier-1.txt', bytes: Buffer.from('EARLIER-TURN-1-SECRET-404\n', 'utf8') },
    ]);
    const earlierWorker = await workerTurn(host, {
      workspaceId,
      threadId: earlier.turn.threadId,
      turnId: earlier.turn.id,
    });
    const earlierPkg = await packageIndex(core, earlierWorker);
    const earlierOnlyPath = earlierPkg.sourceFiles.find(
      (s) => s.name === 'earlier-1.txt'
    )?.packagePath;
    expect(earlierOnlyPath).toBeTruthy();
    accepted(await earlierWorker.finish());

    // Submit the current message with its own single file under the same parent Thread.
    const originalBytes = Buffer.from('CURRENT-BOUNDARY-FILE-505\n', 'utf8');
    const current = await submitMessageWithFiles(core, member, workspaceId, parentThreadId, [
      { name: 'current.txt', bytes: originalBytes },
    ]);
    const worker = await workerTurn(host, {
      workspaceId,
      threadId: current.turn.threadId,
      turnId: current.turn.id,
    });
    const pkg = await packageIndex(core, worker);
    const currentPath = pkg.sourceFiles.find((s) => s.name === 'current.txt')?.packagePath;
    expect(currentPath).toBeTruthy();
    expect(earlierOnlyPath).not.toBe(currentPath);

    // Close the parent Thread to WORKER_AGENT while keeping owner and member authorized.
    await restrictThread(core, workspaceId, owner, {
      target: parentThreadId,
      readers: [owner, member],
      actions: [
        'thread.read',
        'turn.run',
        'runtime.launch',
        'workspace.read',
        'workspace.write',
        'llm.gateway.use',
      ],
      agent: { agentId: WORKER_AGENT, actions: ['workspace.write'] },
    });

    // 1. Current-message file stays readable under the Agent-closed ancestor boundary while member stays authorized.
    const currentRead = await readWorkSource(worker, currentPath!);
    expect(currentRead.isError).not.toBe(true);
    expect(currentRead.structuredContent.text).toContain('CURRENT-BOUNDARY-FILE-505');
    expect(currentRead.structuredContent.text).not.toContain('EARLIER-TURN');

    // 2. Out-of-scope earlier Turn path is refused.
    const earlierRead = await readWorkSource(worker, earlierOnlyPath!);
    expect(earlierRead.isError).toBe(true);
    expect(earlierRead.structuredContent.code).toBe('source_not_selected');
    expect(JSON.stringify(earlierRead)).not.toContain('EARLIER-TURN');

    // 3. Tampered payload on disk fails digest verification and leaks nothing, then restore bytes.
    const payloadPath = join(
      core.dataRoot,
      'workspaces',
      workspaceId,
      'threads',
      current.turn.threadId,
      'turns',
      current.turn.id,
      'inputs',
      '0',
      'payload'
    );
    await writeFile(payloadPath, Buffer.from('TAMPERED-CURRENT-BYTES-606\n', 'utf8'));
    const tamperedRead = await worker.tool('openkit-work', 'work_source_read', {
      path: currentPath!,
    });
    expect(tamperedRead.status !== 200 || tamperedRead.text.includes('"isError":true')).toBe(true);
    expect(tamperedRead.text).not.toContain('TAMPERED-CURRENT-BYTES-606');
    await writeFile(payloadPath, originalBytes);

    // 4. Removing member from the parent Thread boundary immediately revokes access to the current-message file.
    await restrictThread(core, workspaceId, owner, {
      target: parentThreadId,
      readers: [owner],
      actions: [
        'thread.read',
        'turn.run',
        'runtime.launch',
        'workspace.read',
        'workspace.write',
        'llm.gateway.use',
      ],
      agent: { agentId: WORKER_AGENT, actions: ['workspace.write'] },
    });
    const afterParentLoss = await worker.tool('openkit-work', 'work_source_read', {
      path: currentPath!,
    });
    expect(afterParentLoss.status !== 200 || afterParentLoss.text.includes('"isError":true')).toBe(
      true
    );
    expect(afterParentLoss.text).not.toContain('CURRENT-BOUNDARY-FILE-505');
  });

  it('refuses a closed Knowledge page as closed regardless of sensitivity through work_source_read', async () => {
    const { owner, workspaceId } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.worker = (turn) => turn.start();
    const call: Call = async (operation, input, by = owner) =>
      ok(await core.call(operation, { workspaceId, ...input }, by.session, randomUUID()));

    const { id: originThreadId } = await call('thread.create', {
      name: 'Lantern origin',
      visibility: 'workspace',
    });
    const { source } = await call('knowledge.source.register', {
      kind: 'transcript',
      title: 'Lantern transcript',
      content: 'The pavilion lantern stays dry.',
      originatingThreadId: originThreadId,
    });
    const sourceRef = `source:${source.id}@${source.contentDigest}`;
    const workspaceScope = { kind: 'workspace' as const, workspaceId };
    const plainContent = page(
      'Pavilion Plain',
      'The plain pavilion lantern stays dry.',
      workspaceScope,
      [sourceRef]
    );
    const markedOpenContent = page(
      'Pavilion Marked',
      'The marked pavilion lantern stays dry.',
      workspaceScope,
      [sourceRef]
    );
    const firstHead = await call('knowledge.notebook.list', {});
    await call('knowledge.notebook.create', {
      baseRevision: firstHead.notebookRevision,
      path: 'pavilion-plain.md',
      summary: 'Write plain pavilion page',
      content: plainContent,
    });
    const secondHead = await call('knowledge.notebook.list', {});
    await call('knowledge.notebook.create', {
      baseRevision: secondHead.notebookRevision,
      path: 'pavilion-marked.md',
      summary: 'Write marked pavilion page',
      content: markedOpenContent,
    });

    const { id: workThreadId } = await call('thread.create', {
      name: 'Lantern work',
      visibility: 'workspace',
    });
    const { turn } = await call('conversation.submit', {
      threadId: workThreadId,
      targetRef: 'new-task-worker',
      input: 'Which pavilion lantern stays dry?',
    });
    const worker = await workerTurn(host, {
      workspaceId,
      threadId: turn.threadId,
      turnId: turn.id,
    });
    const pkg = await packageIndex(core, worker);
    const plainPath = pkg.knowledgeSelections.find(
      (entry) => entry.knowledgePageId === 'pavilion-plain'
    )?.packagePath;
    const markedPath = pkg.knowledgeSelections.find(
      (entry) => entry.knowledgePageId === 'pavilion-marked'
    )?.packagePath;
    expect(plainPath).toBeTruthy();
    expect(markedPath).toBeTruthy();
    expect((await readWorkSource(worker, plainPath!)).structuredContent.text).toContain(
      'plain pavilion lantern'
    );
    expect((await readWorkSource(worker, markedPath!)).structuredContent.text).toContain(
      'marked pavilion lantern'
    );

    // Mark the second page confidential while its origin Thread is still open to the Worker.
    const editHead = await call('knowledge.notebook.list', {});
    await call('knowledge.notebook.update', {
      baseRevision: editHead.notebookRevision,
      summary: 'Mark second pavilion page confidential',
      changes: [
        {
          path: 'pavilion-marked.md',
          content: markedOpenContent.replace(
            'x-openkit-sensitivity: "normal"',
            'x-openkit-sensitivity: "confidential"'
          ),
        },
      ],
    });
    const openSensitive = await readWorkSource(worker, markedPath!);
    expect(openSensitive.isError).toBe(true);
    expect(openSensitive.structuredContent).toMatchObject({
      code: 'source_unavailable',
      message:
        'This source cannot be given now (this page is marked sensitive). Nothing of it was shown.',
    });

    // Close the origin Thread to the Worker; both pages must now give the same closed answer.
    await restrictThread(core, workspaceId, owner, {
      target: originThreadId,
      readers: [owner],
      actions: [
        'thread.read',
        'turn.run',
        'runtime.launch',
        'workspace.read',
        'workspace.write',
        'llm.gateway.use',
      ],
      agent: { agentId: WORKER_AGENT, actions: ['workspace.write'] },
    });
    const closedPlain = await readWorkSource(worker, plainPath!);
    const closedMarked = await readWorkSource(worker, markedPath!);
    expect(closedPlain.isError).toBe(true);
    expect(closedMarked.isError).toBe(true);
    expect(closedPlain.structuredContent).toMatchObject({
      code: 'source_unavailable',
      message: 'This source cannot be given now (this page is closed). Nothing of it was shown.',
    });
    expect(closedMarked.structuredContent).toEqual(closedPlain.structuredContent);
    expect(JSON.stringify(closedMarked)).not.toContain('sensitive');
    expect(JSON.stringify(closedMarked)).not.toContain('pavilion lantern');
  });
});
