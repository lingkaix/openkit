import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RuntimeConfigFileKind } from '@openkit/app-api-schemas';
import {
  AuthoredProviderProfileSchema,
  GatewayConfigSchema,
  InternalRoleProfilesConfigWriteSchema,
  ModelCatalogSchema,
  ModelPresetsConfigSchema,
  OpenKitConfigSchema,
  UserConfigSchema,
  WorkspaceConfigSchema,
} from '@openkit/config-schema';
import { readRetainedV1 } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { AuthoredAgentConfigSchema } from '../agents/manifest.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { ensureConfigTemplateSurface } from '../storage/fs-layout.js';
import { parseJsoncObject } from './jsonc.js';
import { createRuntimeConfigManager } from './runtime-config.js';
import { RuntimeConfigFileService } from './runtime-config-files.js';
import { unknownConfigKeys } from './unknown-config-keys.js';

const REPOSITORY_ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
const CONFIG_REFERENCE_PATH = join(
  REPOSITORY_ROOT,
  'skills',
  'openkit-ops',
  'references',
  'nanocore-data-root-config.en.md'
);

interface ExtractedJsoncBlock {
  readonly heading: string;
  readonly startLine: number;
  readonly source: string;
}

interface ExampleSpec {
  readonly kind: RuntimeConfigFileKind;
  readonly fileId: string;
  readonly schema: z.ZodType;
  readonly retainedV1?: boolean;
}

const EXAMPLE_WORKSPACE_ID = 'ws_123e4567-e89b-57d3-a456-426614174000';
const EXAMPLE_USER_ID = 'usr_reference-example';

const FULL_FILE_EXAMPLES: ReadonlyMap<string, ExampleSpec> = new Map([
  [
    '`config/server.jsonc`',
    { kind: 'server', fileId: 'server.jsonc', schema: OpenKitConfigSchema, retainedV1: true },
  ],
  [
    '`config/providers/*.provider.jsonc`',
    {
      kind: 'provider',
      fileId: 'providers/openai-primary.provider.jsonc',
      schema: AuthoredProviderProfileSchema,
      retainedV1: true,
    },
  ],
  [
    '`config/gateway.jsonc`',
    { kind: 'gateway', fileId: 'gateway.jsonc', schema: GatewayConfigSchema },
  ],
  [
    '`config/model-presets.jsonc`',
    {
      kind: 'model-preset',
      fileId: 'model-presets.jsonc',
      schema: ModelPresetsConfigSchema,
      retainedV1: true,
    },
  ],
  [
    '`config/internal-role-profiles.jsonc`',
    {
      kind: 'internal-role',
      fileId: 'internal-role-profiles.jsonc',
      schema: InternalRoleProfilesConfigWriteSchema,
    },
  ],
  [
    '`config/agents/*.agent.jsonc`',
    { kind: 'agent', fileId: 'agents/codex.agent.jsonc', schema: AuthoredAgentConfigSchema },
  ],
  [
    '`workspaces/<workspaceId>/config/workspace.jsonc`',
    {
      kind: 'workspace',
      fileId: `workspaces/${EXAMPLE_WORKSPACE_ID}/workspace.jsonc`,
      schema: WorkspaceConfigSchema,
      retainedV1: true,
    },
  ],
  [
    '`users/<userId>/config/user.jsonc`',
    { kind: 'user', fileId: `users/${EXAMPLE_USER_ID}/user.jsonc`, schema: UserConfigSchema },
  ],
  [
    'Model Not In models.dev',
    { kind: 'model-catalog', fileId: 'model-catalog.jsonc', schema: ModelCatalogSchema },
  ],
]);

/** Partial fragment sections that intentionally illustrate nested objects rather than full files. */
const PARTIAL_FRAGMENT_HEADINGS: ReadonlySet<string> = new Set([
  'Optional GitHub Credential Example',
]);

function extractJsoncBlocks(markdown: string): ExtractedJsoncBlock[] {
  const lines = markdown.split(/\r?\n/);
  const blocks: ExtractedJsoncBlock[] = [];
  let heading = '';
  let inJsonc = false;
  let startLine = 0;
  let buffer: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!inJsonc) {
      const headingMatch = /^##\s+(.+?)\s*$/.exec(line);
      if (headingMatch) {
        heading = headingMatch[1]!;
        continue;
      }
      if (/^```jsonc\s*$/.test(line)) {
        inJsonc = true;
        startLine = index + 2;
        buffer = [];
      }
      continue;
    }
    if (/^```\s*$/.test(line)) {
      blocks.push({ heading, startLine, source: buffer.join('\n') });
      inJsonc = false;
      buffer = [];
      continue;
    }
    buffer.push(line);
  }
  if (inJsonc) throw new Error(`Unclosed jsonc code fence starting at line ${startLine}.`);
  return blocks;
}

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('nanocore-data-root-config.en.md full-file JSONC examples', () => {
  it('maps every full-file JSONC example to its production schema and accepts each with zero errors or unknown keys', () => {
    const markdown = readFileSync(CONFIG_REFERENCE_PATH, 'utf8');
    const blocks = extractJsoncBlocks(markdown);
    const seenHeadings = new Set<string>();
    const fullFileDrafts: { readonly id: string; readonly content: string }[] = [];

    for (const block of blocks) {
      const parsed = parseJsoncObject(
        block.source,
        `${CONFIG_REFERENCE_PATH}:${block.startLine} (${block.heading})`
      );
      const isFullFile =
        Object.hasOwn(parsed, 'schemaVersion') ||
        block.heading.includes('.jsonc') ||
        FULL_FILE_EXAMPLES.has(block.heading);
      if (!isFullFile) {
        expect(
          PARTIAL_FRAGMENT_HEADINGS.has(block.heading),
          `Unexpected unmapped JSONC block under "${block.heading}" at line ${block.startLine}.`
        ).toBe(true);
        continue;
      }

      const spec = FULL_FILE_EXAMPLES.get(block.heading);
      expect(
        spec,
        `Full-file JSONC example under "${block.heading}" at line ${block.startLine} has no schema mapping.`
      ).toBeDefined();
      seenHeadings.add(block.heading);

      const result = spec!.retainedV1
        ? readRetainedV1(parsed, (record) => spec!.schema.safeParse(record))
        : spec!.schema.safeParse(parsed);
      expect(
        result.success,
        `Full-file example under "${block.heading}" (line ${block.startLine}) failed ${spec!.kind} schema: ${
          result.success
            ? ''
            : result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
        }`
      ).toBe(true);
      if (result.success) {
        expect(
          unknownConfigKeys(spec!.kind, parsed, result.data),
          `Full-file example under "${block.heading}" (line ${block.startLine}) has unknown keys.`
        ).toEqual([]);
      }
      fullFileDrafts.push({ id: spec!.fileId, content: block.source });
    }

    expect([...seenHeadings].sort()).toEqual([...FULL_FILE_EXAMPLES.keys()].sort());

    // Also run every full-file example through the production RuntimeConfigFileService single-file validation boundary.
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-config-ref-examples-'));
    roots.push(dataRoot);
    ensureConfigTemplateSurface(dataRoot);
    const runtimeConfigManager = createRuntimeConfigManager({ dataRoot });
    const service = new RuntimeConfigFileService({
      dataRoot,
      runtimeConfigManager,
      readRuntimeConfigStatus: () => runtimeConfigManager.status(),
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      userId: EXAMPLE_USER_ID,
      workspaceIds: [EXAMPLE_WORKSPACE_ID],
    });
    const validation = service.validate({ mode: 'safe', files: fullFileDrafts });
    const fileDiagnostics = validation.diagnostics.filter((diagnostic) =>
      fullFileDrafts.some(
        ({ id }) => diagnostic.fileId === id || diagnostic.fileId === `config/${id}`
      )
    );
    expect(fileDiagnostics).toEqual([]);
  });
});
