import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AgentConfigV2Schema,
  BootV1Schema,
  GatewayConfigV1Schema,
  InternalRolesConfigV1WriteSchema,
  ModelCatalogConfigV1Schema,
  ModelPresetsConfigV1Schema,
  ProviderConfigV2Schema,
  ServerRuntimeConfigV1Schema,
  UserPreferencesConfigV1Schema,
  WorkspaceSettingsConfigV2Schema,
} from '@openkit/config-schema';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { parseStrictConfigJsonc } from './config-spine-contract.js';
import { type TolerantConfigKind, unknownConfigKeys } from './unknown-config-keys.js';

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
  readonly kind?: TolerantConfigKind;
  readonly schema: z.ZodType;
}

const FULL_FILE_EXAMPLES: ReadonlyMap<string, ExampleSpec> = new Map([
  ['`config/boot.jsonc`', { schema: BootV1Schema }],
  [
    'Server settings (`server.runtime/default`)',
    { kind: 'server', schema: ServerRuntimeConfigV1Schema },
  ],
  ['Provider (`provider/<id>`)', { kind: 'provider', schema: ProviderConfigV2Schema }],
  ['Gateway (`gateway/default`)', { kind: 'gateway', schema: GatewayConfigV1Schema }],
  [
    'Model presets (`model-presets/default`)',
    { kind: 'model-preset', schema: ModelPresetsConfigV1Schema },
  ],
  [
    'Internal roles (`internal-roles/default`)',
    { kind: 'internal-role', schema: InternalRolesConfigV1WriteSchema },
  ],
  ['Agent (`agent/<id>`)', { kind: 'agent', schema: AgentConfigV2Schema }],
  [
    'Workspace settings (`workspace.settings/default`)',
    { kind: 'workspace', schema: WorkspaceSettingsConfigV2Schema },
  ],
  [
    'User preferences (`user.preferences/default`)',
    { kind: 'user', schema: UserPreferencesConfigV1Schema },
  ],
  ['Model Not In models.dev', { kind: 'model-catalog', schema: ModelCatalogConfigV1Schema }],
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

describe('nanocore-data-root-config.en.md full-file JSONC examples', () => {
  it('maps every full-file JSONC example to its production schema and accepts each with zero errors or unknown keys', () => {
    const markdown = readFileSync(CONFIG_REFERENCE_PATH, 'utf8');
    const blocks = extractJsoncBlocks(markdown);
    const seenHeadings = new Set<string>();

    for (const block of blocks) {
      const parsed = parseStrictConfigJsonc(
        block.source,
        undefined,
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

      const result = spec!.schema.safeParse(parsed);
      expect(
        result.success,
        `Full-file example under "${block.heading}" (line ${block.startLine}) failed ${spec!.kind} schema: ${
          result.success
            ? ''
            : result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
        }`
      ).toBe(true);
      if (result.success && spec!.kind !== undefined) {
        expect(
          unknownConfigKeys(spec!.kind, parsed, result.data),
          `Full-file example under "${block.heading}" (line ${block.startLine}) has unknown keys.`
        ).toEqual([]);
      }
    }

    expect([...seenHeadings].sort()).toEqual([...FULL_FILE_EXAMPLES.keys()].sort());
  });
});
