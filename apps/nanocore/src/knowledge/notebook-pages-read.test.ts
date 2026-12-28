// openkit-test-platform: posix
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId, KNOWLEDGE_NOTEBOOK_COMMIT_SCHEMA_VERSION } from '@openkit/protocol';
import { afterAll, expect, it, vi } from 'vitest';
import { shutdownFileWorker } from '../storage/file-worker-client.js';
import { page } from '../test-support/workspace-content.js';
import { KnowledgeNotebook } from './notebook.js';
import { openNotebook, readStoredNotebook } from './notebook-pages.js';
import { DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT } from './okf.js';

afterAll(async () => {
  await shutdownFileWorker();
});

it.each([false, true] as const)(
  'keeps externallyInfluenced %s when it reads a stored notebook',
  async (externallyInfluenced) => {
    const root = mkdtempSync(join(tmpdir(), 'notebook-pages-read-'));
    try {
      const workspaceId = allocateEntityId('ws');
      const knowledgeBaseId = allocateEntityId('kb');
      const repositoryPath = join(root, 'notebook.git');
      const notebook = new KnowledgeNotebook({ repositoryPath });
      const revision = notebook.initialize({
        files: {
          'page-0.md': page('Page 0', 'The ferry leaves at nine.', {
            kind: 'workspace',
            workspaceId,
          }),
        },
        metadata: {
          summary: 'Create a stored notebook',
          changeRequest: { requestId: 'pages-read', inputDigest: `sha256:${'1'.repeat(64)}` },
          producer: { kind: 'user', id: allocateEntityId('usr') },
          authority: { kind: 'direct', instructionReference: 'fixture:pages-read' },
          sourceReferences: [],
          externallyInfluenced,
        },
      });
      const stored = await readStoredNotebook(
        {
          ownerRoot: root,
          rawRoot: join(root, 'raw'),
          ownerScope: { kind: 'workspace', workspaceId },
          notebook,
          revision,
          knowledgeBaseId,
          scopeSchemaText: '',
        },
        async () => new Map(),
        undefined
      );
      expect(stored.metadata.externallyInfluenced).toBe(externallyInfluenced);
      expect(stored.metadata).not.toHaveProperty('revision');
      expect(stored.metadata).not.toHaveProperty('entries');
      expect(stored.metadata).not.toHaveProperty('parentRevision');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
);

function delegatedPage(
  title: string,
  body: string,
  owner: { readonly kind: 'workspace'; readonly workspaceId: string }
): string {
  return page(title, body, owner).replace(
    'x-openkit-review-state: "user-authored"',
    'x-openkit-review-state: "delegated"'
  );
}

it('resolves delegated page introducing commits in one batch across root, agent, and user commits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'notebook-pages-delegated-'));
  try {
    const workspaceId = allocateEntityId('ws');
    const knowledgeBaseId = allocateEntityId('kb');
    const userId = allocateEntityId('usr');
    const agentId = 'knowledge-manager';
    const ownerScope = { kind: 'workspace' as const, workspaceId };
    const repositoryPath = join(root, 'notebook.git');
    const notebook = new KnowledgeNotebook({ repositoryPath });
    const digest = (digit: string) => `sha256:${digit.repeat(64)}`;

    const rootFiles: Record<string, string> = {
      'user-0.md': page('User 0', 'Authored directly by a person.', ownerScope),
    };
    for (let i = 0; i < 10; i++) {
      rootFiles[`root-${i}.md`] = delegatedPage(
        `Root ${i}`,
        `Root commit claiming delegated ${i}.`,
        ownerScope
      );
    }
    const rev1 = notebook.initialize({
      files: rootFiles,
      scopeSchemaText: DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT,
      metadata: {
        summary: 'Root user commit',
        changeRequest: { requestId: 'delegated-1', inputDigest: digest('1') },
        producer: { kind: 'user', id: userId },
        authority: { kind: 'direct', instructionReference: 'fixture:delegated-1' },
        sourceReferences: [],
      },
    });

    const commit2Changes: Record<string, string> = {
      'root-0.md': delegatedPage(
        'Root 0 Updated',
        'Overwritten by an agent under delegated authority.',
        ownerScope
      ),
    };
    for (let i = 0; i < 20; i++) {
      commit2Changes[`agent-a-${i}.md`] = delegatedPage(
        `Agent A ${i}`,
        `Delegated page A ${i}.`,
        ownerScope
      );
    }
    const rev2 = notebook.prepareAndPublishSync({
      baseRevision: rev1,
      changes: commit2Changes,
      metadata: {
        summary: 'Agent delegated batch',
        changeRequest: { requestId: 'delegated-2', inputDigest: digest('2') },
        producer: { kind: 'agent', id: agentId, responsibleUserId: userId },
        authority: {
          kind: 'delegated',
          settingReference: 'setting:delegated',
          settingDigest: digest('a'),
        },
        sourceReferences: [],
      },
    });

    const commit3Changes: Record<string, string> = {};
    for (let i = 0; i < 10; i++) {
      commit3Changes[`agent-b-${i}.md`] = delegatedPage(
        `Agent B ${i}`,
        `Proposal-authored delegated page B ${i}.`,
        ownerScope
      );
    }
    const rev3 = notebook.prepareAndPublishSync({
      baseRevision: rev2,
      changes: commit3Changes,
      metadata: {
        summary: 'Agent proposal batch',
        changeRequest: { requestId: 'delegated-3', inputDigest: digest('3') },
        producer: { kind: 'agent', id: agentId, responsibleUserId: userId },
        authority: { kind: 'proposal', proposalId: 'prp_batch_test', versionNumber: 1 },
        sourceReferences: [],
      },
    });

    const rev4 = notebook.prepareAndPublishSync({
      baseRevision: rev3,
      changes: {
        'agent-a-0.md': delegatedPage(
          'Agent A 0 Overwritten By User',
          'Rewritten by a user commit while still claiming delegated.',
          ownerScope
        ),
      },
      metadata: {
        summary: 'User overwrite of delegated page',
        changeRequest: { requestId: 'delegated-4', inputDigest: digest('4') },
        producer: { kind: 'user', id: userId },
        authority: { kind: 'direct', instructionReference: 'fixture:delegated-4' },
        sourceReferences: [],
      },
    });

    const stored = await readStoredNotebook(
      {
        ownerRoot: root,
        rawRoot: join(root, 'raw'),
        ownerScope,
        notebook,
        revision: rev4,
        knowledgeBaseId,
        scopeSchemaText: DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT,
      },
      async () => new Map(),
      undefined
    );
    const opened = openNotebook(
      stored,
      { threadIds: [], turnIds: [], itemIds: [] },
      () => true,
      async () => opened
    );

    const singleSpy = vi.spyOn(notebook, 'introducingRevisionAsync');
    const batchSpy = vi.spyOn(notebook, 'introducingRevisionsAsync');
    try {
      const results = new Map<string, Awaited<ReturnType<typeof opened.exclusionOf>>>();
      for (const [id, entry] of opened.pages) {
        results.set(id, await opened.exclusionOf(entry, ['active']));
      }

      expect(singleSpy).toHaveBeenCalledTimes(0);
      expect(batchSpy).toHaveBeenCalledTimes(1);
      expect(results.get('user-0')).toBeNull();
      expect(results.get('root-0')).toBeNull();
      for (let i = 1; i < 10; i++) {
        expect(results.get(`root-${i}`)).toMatchObject({
          reason: 'lower_conformance',
          eligibilityReason: 'review_state_ineligible',
        });
      }
      expect(results.get('agent-a-0')).toMatchObject({
        reason: 'lower_conformance',
        eligibilityReason: 'review_state_ineligible',
      });
      for (let i = 1; i < 20; i++) {
        expect(results.get(`agent-a-${i}`)).toBeNull();
      }
      for (let i = 0; i < 10; i++) {
        expect(results.get(`agent-b-${i}`)).toBeNull();
      }
    } finally {
      singleSpy.mockRestore();
      batchSpy.mockRestore();
    }

    const cancelled = new AbortController();
    cancelled.abort(new DOMException('Cancelled by test', 'AbortError'));
    const openedCancelled = openNotebook(
      stored,
      { threadIds: [], turnIds: [], itemIds: [] },
      () => true,
      async () => openedCancelled,
      new Set(),
      undefined,
      cancelled.signal
    );
    const delegatedEntry = openedCancelled.pages.get('agent-a-1')!;
    await expect(openedCancelled.exclusionOf(delegatedEntry, ['active'])).rejects.toMatchObject({
      name: 'AbortError',
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('keeps delegated eligibility readable when raw pages/ history exceeds 33 MiB, including pre-tip and root pages', async () => {
  const root = mkdtempSync(join(tmpdir(), 'notebook-pages-long-history-'));
  try {
    const workspaceId = allocateEntityId('ws');
    const knowledgeBaseId = allocateEntityId('kb');
    const userId = allocateEntityId('usr');
    const agentId = 'knowledge-manager';
    const ownerScope = { kind: 'workspace' as const, workspaceId };
    const repositoryPath = join(root, 'notebook.git');
    const notebook = new KnowledgeNotebook({ repositoryPath });
    const digest = (digit: string) => `sha256:${digit.repeat(64)}`;
    const gitEnv = {
      ...process.env,
      LANG: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'OpenKit',
      GIT_AUTHOR_EMAIL: 'openkit',
      GIT_COMMITTER_NAME: 'OpenKit',
      GIT_COMMITTER_EMAIL: 'openkit',
    };
    const git = (args: readonly string[], input?: string) =>
      execFileSync('git', [`--git-dir=${repositoryPath}`, ...args], {
        input,
        encoding: 'utf8',
        env: gitEnv,
      }).trim();

    // Commit 1 (root, user producer): 998 pages (v0) + 1 forged delegated root page + 1 placeholder.
    const rootFiles: Record<string, string> = {
      'root-forged.md': delegatedPage(
        'Root Forged',
        'Claimed delegated in root user commit.',
        ownerScope
      ),
      'earlier-valid.md': delegatedPage('Earlier Placeholder', 'Before commit 5.', ownerScope),
    };
    for (let i = 0; i < 998; i++) {
      rootFiles[`page-${String(i).padStart(4, '0')}.md`] = delegatedPage(
        `Page ${i}`,
        `Version A body for page ${i}.`,
        ownerScope
      );
    }
    const rev1 = notebook.initialize({
      files: rootFiles,
      scopeSchemaText: DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT,
      metadata: {
        summary: 'Root user commit',
        changeRequest: { requestId: 'long-1', inputDigest: digest('1') },
        producer: { kind: 'user', id: userId },
        authority: { kind: 'direct', instructionReference: 'fixture:long-1' },
        sourceReferences: [],
      },
    });

    // Commit 2 (agent delegated): introduces the final bytes of `earlier-valid.md` and version B of
    // all 998 bulk pages. Commit 3 (agent delegated): switches the 998 bulk pages to version A while
    // keeping `root-forged.md` and `earlier-valid.md` untouched.
    const vBChanges: Record<string, string> = {
      'earlier-valid.md': delegatedPage(
        'Earlier Valid',
        'Introduced by agent well before the tip and untouched afterward.',
        ownerScope
      ),
    };
    const vAChanges: Record<string, string> = {};
    for (let i = 0; i < 998; i++) {
      const name = `page-${String(i).padStart(4, '0')}.md`;
      vBChanges[name] = delegatedPage(`Page ${i}`, `Version B body for page ${i}.`, ownerScope);
      vAChanges[name] = delegatedPage(`Page ${i}`, `Version A2 body for page ${i}.`, ownerScope);
    }
    const rev2 = notebook.prepareAndPublishSync({
      baseRevision: rev1,
      changes: vBChanges,
      metadata: {
        summary: 'Agent delegated earlier-valid and vB',
        changeRequest: { requestId: 'long-2', inputDigest: digest('2') },
        producer: { kind: 'agent', id: agentId, responsibleUserId: userId },
        authority: {
          kind: 'delegated',
          settingReference: 'setting:long',
          settingDigest: digest('b'),
        },
        sourceReferences: [],
      },
    });
    const rev3 = notebook.prepareAndPublishSync({
      baseRevision: rev2,
      changes: vAChanges,
      metadata: {
        summary: 'Agent delegated vA2',
        changeRequest: { requestId: 'long-3', inputDigest: digest('3') },
        producer: { kind: 'agent', id: agentId, responsibleUserId: userId },
        authority: {
          kind: 'delegated',
          settingReference: 'setting:long',
          settingDigest: digest('a'),
        },
        sourceReferences: [],
      },
    });

    // Alternate the two valid trees for 230 revisions (~38 MiB raw pages/ log > 33 MiB limit).
    const treeB = git(['rev-parse', `${rev2}^{tree}`]);
    const treeA = git(['rev-parse', `${rev3}^{tree}`]);
    let head = rev3;
    for (let step = 4; step <= 232; step++) {
      const tree = step % 2 === 0 ? treeB : treeA;
      const msg = `${JSON.stringify({
        schemaVersion: KNOWLEDGE_NOTEBOOK_COMMIT_SCHEMA_VERSION,
        summary: `Agent delegated revision ${step}`,
        changeRequest: { requestId: `long-${step}`, inputDigest: digest('c') },
        producer: { kind: 'agent', id: agentId, responsibleUserId: userId },
        authority: {
          kind: 'delegated',
          settingReference: 'setting:long',
          settingDigest: digest('d'),
        },
        sourceReferences: [],
      })}\n`;
      head = git(['commit-tree', tree, '-p', head, '-F', '-'], msg);
    }
    git(['update-ref', 'refs/heads/published', head]);

    const stored = await readStoredNotebook(
      {
        ownerRoot: root,
        rawRoot: join(root, 'raw'),
        ownerScope,
        notebook,
        revision: head,
        knowledgeBaseId,
        scopeSchemaText: DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT,
      },
      async () => new Map(),
      undefined
    );
    const opened = openNotebook(
      stored,
      { threadIds: [], turnIds: [], itemIds: [] },
      () => true,
      async () => opened
    );

    // Tip-introduced delegated page, pre-tip delegated page (commit 2), and root forged page (commit 1)
    // must all resolve without hitting the 33 MiB Git buffer ceiling.
    expect(await opened.exclusionOf(opened.pages.get('page-0000')!, ['active'])).toBeNull();
    expect(await opened.exclusionOf(opened.pages.get('earlier-valid')!, ['active'])).toBeNull();
    expect(await opened.exclusionOf(opened.pages.get('root-forged')!, ['active'])).toMatchObject({
      reason: 'lower_conformance',
      eligibilityReason: 'review_state_ineligible',
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
