// openkit-test-platform: posix
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RETAINED_FORMAT_VERSION } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';

import {
  getConfigPolicyCatalog,
  getConfigSchemaCatalog,
  materializeWorkspaceRoots,
  WorkspaceConfigSchema,
  WorkspaceRootSchema,
  WorkspaceRootValidationError,
} from './index.js';

/**
 * Creates a temporary workspace root for materialization tests.
 *
 * @returns Workspace root path.
 */
function createWorkspaceRoot(): string {
  return mkdtempSync(join(tmpdir(), 'openkit-workspace-config-'));
}

describe('workspace config schema', () => {
  it('admits authored Workspace format v1 with descriptive additions', () => {
    const parsed = WorkspaceConfigSchema.parse({
      schemaVersion: RETAINED_FORMAT_VERSION,
      workspace: { name: 'Versioned Workspace' },
      futureNote: 'retained description',
    });
    expect(parsed).toMatchObject({
      schemaVersion: RETAINED_FORMAT_VERSION,
      workspace: { name: 'Versioned Workspace' },
    });
    expect(parsed).not.toHaveProperty('futureNote');
  });

  it('refuses missing or unknown authored Workspace format versions', () => {
    expect(WorkspaceConfigSchema.safeParse({ workspace: { name: 'Missing marker' } }).success).toBe(
      false
    );
    expect(
      WorkspaceConfigSchema.safeParse({ schemaVersion: 2, workspace: { name: 'Unknown marker' } })
        .success
    ).toBe(false);
  });

  it('preserves exact Assistant Skill IDs alongside retained repository inspection settings', () => {
    const assistant = {
      resources: { skillIds: ['skill-review', 'skill-research'] },
      repositoryInspection: { enabled: false, excludedPaths: ['private'] },
    };
    const parsed = WorkspaceConfigSchema.parse({
      schemaVersion: RETAINED_FORMAT_VERSION,
      workspace: { name: 'Selected Skills', assistant },
    });

    expect(parsed.workspace.assistant).toEqual(assistant);
  });

  it.each([undefined, {}, { resources: { skillIds: [] } }])(
    'admits empty or omitted Assistant resource selection: %j',
    (assistant) => {
      const parsed = WorkspaceConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        workspace: { name: 'No selected Skills', ...(assistant ? { assistant } : {}) },
      });

      expect(parsed.workspace.assistant).toMatchObject({
        repositoryInspection: { enabled: true, excludedPaths: [] },
      });
      expect(parsed.workspace.assistant).toMatchObject(assistant ?? {});
      expect(parsed.workspace.assistant).not.toHaveProperty('resources.skillIds.0');
    }
  );

  it.each([
    { skillIds: ['skill-review', 'skill-review'] },
    { skillIds: [''] },
    { skillIds: [1] },
    { skillIds: [{ id: 'skill-review' }] },
    { skillIds: 'all' },
    { skillIds: null },
    {},
    null,
  ])('rejects malformed or duplicate Assistant Skill selections: %j', (resources) => {
    expect(
      WorkspaceConfigSchema.safeParse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        workspace: { name: 'Invalid selection', assistant: { resources } },
      }).success
    ).toBe(false);
  });

  it.each([
    { implementation: 'return true;' },
    { credentialRef: 'vault:private' },
    { path: '/host/skills/review' },
    { activeVersion: 'latest' },
    { allInstalled: true },
    { tools: ['administration.configuration.read'] },
    { userId: 'user_other' },
    { mcp: [{ serverId: 'server_other' }] },
    { command: 'sh' },
  ])('rejects inline execution and authority fields in Assistant resources: %j', (extra) => {
    expect(
      WorkspaceConfigSchema.safeParse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        workspace: {
          name: 'Invalid resource authority',
          assistant: { resources: { skillIds: ['skill-review'], ...extra } },
        },
      }).success
    ).toBe(false);
  });

  it('loads retained authored inspection settings and host-dir roots after host retirement', () => {
    const parsed = WorkspaceConfigSchema.parse({
      schemaVersion: RETAINED_FORMAT_VERSION,
      workspace: {
        name: 'Config schema workspace',
        defaultAgentId: 'agent_codex',
        assistant: {
          repositoryInspection: {
            enabled: false,
            excludedPaths: ['private', 'secrets.env'],
          },
        },
        roots: [
          {
            id: 'data',
            kind: 'host-dir',
            path: 'files/data',
            access: 'read-only',
          },
        ],
      },
    });

    expect(parsed.workspace?.roots[0]).toMatchObject({
      id: 'data',
      path: 'files/data',
      createIfMissing: false,
    });
    expect(parsed.workspace?.assistant?.repositoryInspection?.enabled).toBe(false);
    expect(parsed.workspace?.assistant?.repositoryInspection?.excludedPaths).toEqual([
      'private',
      'secrets.env',
    ]);
    expect(parsed.workspace?.name).toBe('Config schema workspace');
    expect(parsed.workspace?.defaultAgentId).toBe('agent_codex');
  });

  it('requires a name and rejects retired workspace-global execution defaults', () => {
    expect(() =>
      WorkspaceConfigSchema.parse({ schemaVersion: RETAINED_FORMAT_VERSION, workspace: {} })
    ).toThrow();
    expect(() =>
      WorkspaceConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        workspace: {
          name: 'Retired defaults workspace',
          defaultModelId: 'reasoning',
          defaultSkillIds: ['skill_protocol'],
        },
      })
    ).toThrow();
  });

  it('binds reusable Agent credential requirements and rejects direct Workspace grants', () => {
    const parsed = WorkspaceConfigSchema.parse({
      schemaVersion: RETAINED_FORMAT_VERSION,
      workspace: {
        name: 'Credential workspace',
        agents: [
          {
            agentId: 'agent_codex',
            credentialBindings: [
              {
                requirementId: 'github-token',
                vaultGrantId: 'grant_00000000-0000-7e7f-9490-8daf56dd548e',
              },
            ],
            sandbox: {
              credentialDeclarations: [
                {
                  id: 'github_token',
                  purpose: 'Authenticate GitHub CLI.',
                  requirementId: 'github-token',
                  targetEnvVarName: 'GITHUB_TOKEN',
                  visibility: 'runtime-env',
                },
              ],
            },
          },
        ],
      },
    });

    expect(parsed.workspace.agents[0]?.credentialBindings).toEqual([
      { requirementId: 'github-token', vaultGrantId: 'grant_00000000-0000-7e7f-9490-8daf56dd548e' },
    ]);
    expect(() =>
      WorkspaceConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        workspace: {
          name: 'Invalid direct grant workspace',
          agents: [
            {
              agentId: 'agent_codex',
              sandbox: {
                credentialDeclarations: [
                  {
                    id: 'github_token',
                    targetEnvVarName: 'GITHUB_TOKEN',
                    vaultGrantId: 'grant_00000000-0000-7e7f-9490-8daf56dd548e',
                    visibility: 'runtime-env',
                  },
                ],
              },
            },
          ],
        },
      })
    ).toThrow(/must bind reusable credential requirements/);
  });

  it('rejects unsupported kinds, absolute paths, traversal, and duplicate ids', () => {
    expect(() =>
      WorkspaceRootSchema.parse({
        id: 'data',
        kind: 's3',
        path: 'files/data',
        access: 'read-only',
      })
    ).toThrow();
    expect(() =>
      WorkspaceRootSchema.parse({
        id: 'data',
        kind: 'host-dir',
        path: '/tmp/data',
        access: 'read-only',
      })
    ).toThrow();
    expect(() =>
      WorkspaceRootSchema.parse({
        id: 'data',
        kind: 'host-dir',
        path: '../data',
        access: 'read-only',
      })
    ).toThrow();
    expect(() =>
      WorkspaceConfigSchema.parse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        workspace: {
          name: 'Duplicate roots workspace',
          roots: [
            { id: 'data', kind: 'host-dir', path: 'files/data', access: 'read-only' },
            { id: 'data', kind: 'host-dir', path: 'files/other', access: 'read-only' },
          ],
        },
      })
    ).toThrow();
  });

  it('allows createIfMissing only for read-write roots', () => {
    expect(() =>
      WorkspaceRootSchema.parse({
        id: 'data',
        kind: 'host-dir',
        path: 'files/data',
        access: 'read-only',
        createIfMissing: true,
      })
    ).toThrow();
    expect(
      WorkspaceRootSchema.parse({
        id: 'outputs',
        kind: 'host-dir',
        path: 'artifacts',
        access: 'read-write',
        createIfMissing: true,
      }).createIfMissing
    ).toBe(true);
  });

  it('rejects duplicate agent bindings, internal-role bindings, and credential requirement ids', () => {
    const grantId = 'grant_00000000-0000-7e7f-9490-8daf56dd548e';
    const dupAgents = WorkspaceConfigSchema.safeParse({
      schemaVersion: RETAINED_FORMAT_VERSION,
      workspace: {
        name: 'Duplicate agents',
        agents: [{ agentId: 'agent_codex' }, { agentId: 'agent_codex' }],
      },
    });
    expect(dupAgents.success).toBe(false);
    if (!dupAgents.success) {
      expect(dupAgents.error.issues).toContainEqual(
        expect.objectContaining({
          path: ['workspace', 'agents', 1, 'agentId'],
          message: 'Duplicate agentId: agent_codex.',
        })
      );
    }

    const dupRoles = WorkspaceConfigSchema.safeParse({
      schemaVersion: RETAINED_FORMAT_VERSION,
      workspace: {
        name: 'Duplicate roles',
        internalRoles: [{ roleId: 'assistant' }, { roleId: 'assistant' }],
      },
    });
    expect(dupRoles.success).toBe(false);
    if (!dupRoles.success) {
      expect(dupRoles.error.issues).toContainEqual(
        expect.objectContaining({
          path: ['workspace', 'internalRoles', 1, 'roleId'],
          message: 'Duplicate roleId: assistant.',
        })
      );
    }

    const dupReqs = WorkspaceConfigSchema.safeParse({
      schemaVersion: RETAINED_FORMAT_VERSION,
      workspace: {
        name: 'Duplicate requirements',
        agents: [
          {
            agentId: 'agent_codex',
            credentialBindings: [
              { requirementId: 'github-token', vaultGrantId: grantId },
              { requirementId: 'github-token', vaultGrantId: grantId },
            ],
          },
        ],
      },
    });
    expect(dupReqs.success).toBe(false);
    if (!dupReqs.success) {
      expect(dupReqs.error.issues).toContainEqual(
        expect.objectContaining({
          path: ['workspace', 'agents', 0, 'credentialBindings', 1, 'requirementId'],
          message: 'Duplicate requirementId: github-token.',
        })
      );
    }
  });

  it('rejects unsafe repositoryInspection excludedPaths and unknown assistant fields', () => {
    for (const excludedPath of ['/abs/path', '../escape', 'win\\path', 'empty//segment', '']) {
      expect(
        WorkspaceConfigSchema.safeParse({
          schemaVersion: RETAINED_FORMAT_VERSION,
          workspace: {
            name: 'Unsafe inspection path',
            assistant: { repositoryInspection: { excludedPaths: [excludedPath] } },
          },
        }).success,
        excludedPath
      ).toBe(false);
    }
    expect(
      WorkspaceConfigSchema.safeParse({
        schemaVersion: RETAINED_FORMAT_VERSION,
        workspace: {
          name: 'Strict inspection section',
          assistant: { repositoryInspection: { enabled: true, extra: true } },
        },
      }).success
    ).toBe(false);
  });
});

describe('workspace root materialization', () => {
  it('materializes host roots inside the workspace root', () => {
    const workspaceRoot = createWorkspaceRoot();
    mkdirSync(join(workspaceRoot, 'files', 'data'), { recursive: true });

    const roots = materializeWorkspaceRoots({
      workspaceRoot,
      config: {
        schemaVersion: RETAINED_FORMAT_VERSION,
        workspace: {
          name: 'Materialized workspace',
          roots: [{ id: 'data', kind: 'host-dir', path: 'files/data', access: 'read-only' }],
        },
      },
    });
    const expectedPath = realpathSync(join(workspaceRoot, 'files', 'data'));

    expect(roots).toEqual([
      {
        id: 'data',
        sourceKind: 'host-dir',
        sourcePath: expectedPath,
        workerPath: expectedPath,
        access: 'read-only',
      },
    ]);
  });

  it('creates allowed read-write output roots and rejects missing inputs', () => {
    const workspaceRoot = createWorkspaceRoot();

    expect(() =>
      materializeWorkspaceRoots({
        workspaceRoot,
        config: {
          schemaVersion: RETAINED_FORMAT_VERSION,
          workspace: {
            name: 'Missing input workspace',
            roots: [{ id: 'data', kind: 'host-dir', path: 'files/data', access: 'read-only' }],
          },
        },
      })
    ).toThrow(WorkspaceRootValidationError);

    const roots = materializeWorkspaceRoots({
      workspaceRoot,
      createMissing: true,
      config: {
        schemaVersion: RETAINED_FORMAT_VERSION,
        workspace: {
          name: 'Output workspace',
          roots: [
            {
              id: 'outputs',
              kind: 'host-dir',
              path: 'artifacts',
              access: 'read-write',
              createIfMissing: true,
            },
          ],
        },
      },
    });

    const outputRoot = roots[0];
    expect(outputRoot?.sourceKind).toBe('host-dir');
    if (outputRoot?.sourceKind !== 'host-dir') {
      throw new Error('Expected host-dir workspace root');
    }
    expect(outputRoot.sourcePath).toBe(realpathSync(join(workspaceRoot, 'artifacts')));
  });

  it('rejects symlink escapes during materialization', () => {
    const workspaceRoot = createWorkspaceRoot();
    const outsideRoot = mkdtempSync(join(tmpdir(), 'openkit-outside-root-'));
    symlinkSync(outsideRoot, join(workspaceRoot, 'linked'));

    expect(() =>
      materializeWorkspaceRoots({
        workspaceRoot,
        config: {
          schemaVersion: RETAINED_FORMAT_VERSION,
          workspace: {
            name: 'Symlink workspace',
            roots: [{ id: 'linked', kind: 'host-dir', path: 'linked', access: 'read-only' }],
          },
        },
      })
    ).toThrow(WorkspaceRootValidationError);
  });

  it('rejects a workspace root path that resolves to a regular file instead of a directory', () => {
    const workspaceRoot = createWorkspaceRoot();
    writeFileSync(join(workspaceRoot, 'not-a-dir'), 'file-bytes');

    let caught: unknown;
    try {
      materializeWorkspaceRoots({
        workspaceRoot,
        config: {
          schemaVersion: RETAINED_FORMAT_VERSION,
          workspace: {
            name: 'File root workspace',
            roots: [{ id: 'file-root', kind: 'host-dir', path: 'not-a-dir', access: 'read-only' }],
          },
        },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WorkspaceRootValidationError);
    expect((caught as WorkspaceRootValidationError).diagnostics).toEqual([
      expect.objectContaining({
        code: 'workspace_root_not_directory',
        path: '$.workspace.roots.file-root.path',
      }),
    ]);
  });
});

describe('config catalogs', () => {
  it('exports workspace schemas and policy entries', () => {
    expect(getConfigSchemaCatalog().some((entry) => entry.kind === 'workspace')).toBe(true);
    expect(getConfigPolicyCatalog()).toContainEqual(
      expect.objectContaining({
        kind: 'workspace',
        path: '$.workspace.roots',
        owner: 'workspace',
        reloadClass: 'session-scoped',
      })
    );
  });
});
