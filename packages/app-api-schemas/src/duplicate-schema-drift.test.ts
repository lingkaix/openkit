import {
  AgentEnvironmentBuildEgressSchema,
  LightAppDefinitionVersionRecordSchema,
  SkillCandidateRecordSchema,
  SkillEntryRecordSchema,
  SkillVersionRecordSchema,
  WorkspaceMcpToolNameSchema,
} from '@openkit/config-schema';
import { describe, expect, it } from 'vitest';
import { supplyReadSet } from '../test-support/supply.js';
import { LightAppDefinitionVersionSchema } from './light-app-definitions.js';
import {
  CreateMcpConfigRequestSchema,
  McpCatalogEntrySchema,
  SkillCatalogCandidateSchema,
  SkillCatalogEntrySchema,
  SkillCatalogVersionSchema,
  UpdateMcpBindingRequestSchema,
} from './resource-catalog.js';
import { WorkerEnvironmentImageDeclarationSchema } from './worker-environment.js';

const timestamp = '2026-10-01T10:00:00.000Z';
const digest = `sha256:${'a'.repeat(64)}`;
const requestId = '11111111-1111-4111-8111-111111111111';
const producer = { id: 'user-1', kind: 'user' as const };

function buildDeclaration(host: string) {
  return {
    arguments: {},
    contextDigest: 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    contextRef: 'build-context://empty/v1',
    egress: [{ host, port: 443 }],
    input: { content: 'FROM node:24\n', digest, kind: 'dockerfile' as const },
    kind: 'build' as const,
    layerLimit: 16,
    outputLimitBytes: 1_073_741_824,
    timeLimitSeconds: 600,
  };
}

function definitionVersion(definitionJson: string) {
  return {
    entryId: 'notes',
    digest,
    parentDigest: null,
    producer,
    createdAt: timestamp,
    definitionJson,
  };
}

const skillProvenance = {
  baseDigest: null,
  pluginMemberKey: null,
  pluginVersionDigest: null,
  sourceCommit: null,
  sourceSubpath: null,
  uploadedSourceId: null,
};

describe('GB-DUP2-02 worker environment egress host', () => {
  it('accepts only hostname or IP egress hosts on both copies', () => {
    const urlHost = 'https://registry.npmjs.org/path';
    expect(
      AgentEnvironmentBuildEgressSchema.safeParse([{ host: urlHost, port: 443 }]).success
    ).toBe(false);
    expect(
      WorkerEnvironmentImageDeclarationSchema.safeParse(buildDeclaration(urlHost)).success
    ).toBe(false);
    expect(
      AgentEnvironmentBuildEgressSchema.safeParse([{ host: 'registry.npmjs.org', port: 443 }])
        .success
    ).toBe(true);
    expect(
      WorkerEnvironmentImageDeclarationSchema.safeParse(buildDeclaration('registry.npmjs.org'))
        .success
    ).toBe(true);
    expect(
      WorkerEnvironmentImageDeclarationSchema.safeParse(buildDeclaration('127.0.0.1')).success
    ).toBe(true);
  });
});

describe('GB-DUP2-03 light app definitionJson', () => {
  it('refuses empty and over-256-KiB UTF-8 definition bytes on both copies', () => {
    const empty = definitionVersion('');
    expect(LightAppDefinitionVersionRecordSchema.safeParse(empty).success).toBe(false);
    expect(LightAppDefinitionVersionSchema.safeParse(empty).success).toBe(false);

    const oversized = definitionVersion('é'.repeat(131_073));
    expect(LightAppDefinitionVersionRecordSchema.safeParse(oversized).success).toBe(false);
    expect(LightAppDefinitionVersionSchema.safeParse(oversized).success).toBe(false);

    const accepted = definitionVersion('{}');
    expect(LightAppDefinitionVersionRecordSchema.safeParse(accepted).success).toBe(true);
    expect(LightAppDefinitionVersionSchema.safeParse(accepted).success).toBe(true);
  });

  it('enforces the inclusive 256 KiB UTF-8 limit on the Config record and App view', () => {
    const atLimit = 'é'.repeat(131_072);
    for (const schema of [LightAppDefinitionVersionRecordSchema, LightAppDefinitionVersionSchema]) {
      expect(schema.safeParse(definitionVersion(atLimit)).success).toBe(true);
      expect(schema.safeParse(definitionVersion(`${atLimit}x`)).success).toBe(false);
    }
  });
});

describe('GB-DUP2-04 catalog tool names and skill bounds', () => {
  it('refuses whitespace and over-long MCP tool names on both copies', () => {
    for (const name of [' tool ', 'x'.repeat(257)]) {
      expect(WorkspaceMcpToolNameSchema.safeParse(name).success).toBe(false);
      expect(
        CreateMcpConfigRequestSchema.safeParse({
          allowedTools: [name],
          declaration: { kind: 'http', endpoint: 'https://echo.example.test/mcp', headers: {} },
          displayName: 'Example',
          expectedReadSet: supplyReadSet(null),
          requestId,
        }).success
      ).toBe(false);
      expect(
        UpdateMcpBindingRequestSchema.safeParse({
          allowedTools: [name],
          bindingRevision: 1,
          enabled: true,
          expectedReadSet: supplyReadSet(2),
          requestId,
          schemaPolicy: 'tracking',
        }).success
      ).toBe(false);
      expect(
        McpCatalogEntrySchema.safeParse({
          allowedTools: [name],
          availability: 'available',
          bindingRevision: 1,
          currentVersionDigest: digest,
          displayName: 'Echo',
          enabled: true,
          id: 'echo',
          schemaPolicy: 'tracking',
          timeoutMs: 2000,
          transportKind: 'http',
          versions: [],
        }).success
      ).toBe(false);
    }

    expect(WorkspaceMcpToolNameSchema.safeParse('search').success).toBe(true);
    expect(
      CreateMcpConfigRequestSchema.safeParse({
        allowedTools: ['search'],
        declaration: { kind: 'http', endpoint: 'https://echo.example.test/mcp', headers: {} },
        displayName: 'Example',
        expectedReadSet: supplyReadSet(null),
        requestId,
      }).success
    ).toBe(true);
  });

  it('matches owner skill description, publisher version, and summary bounds', () => {
    const entry = {
      availability: 'available' as const,
      currentDigest: null,
      description: '',
      displayName: 'Deploy',
      id: 'deploy-helper',
    };
    expect(SkillEntryRecordSchema.safeParse(entry).success).toBe(false);
    expect(SkillCatalogEntrySchema.safeParse(entry).success).toBe(false);

    const version = {
      contentState: 'retained' as const,
      createdAt: timestamp,
      digest,
      digestFormat: 'openkit-tree-v1' as const,
      entryId: 'deploy-helper',
      inventory: [],
      producer,
      provenance: skillProvenance,
      publisherVersion: '',
    };
    expect(SkillVersionRecordSchema.safeParse(version).success).toBe(false);
    expect(SkillCatalogVersionSchema.safeParse(version).success).toBe(false);

    const candidate = {
      baseDigest: null,
      candidateDigest: digest,
      createdAt: timestamp,
      decision: null,
      disposition: 'proposed' as const,
      entryId: 'deploy-helper',
      id: 'cand_01890f3e-0000-7000-8000-000000000001',
      producer,
      submitter: null,
      summary: 'x'.repeat(4097),
    };
    expect(SkillCandidateRecordSchema.safeParse(candidate).success).toBe(false);
    expect(SkillCatalogCandidateSchema.safeParse(candidate).success).toBe(false);
  });
});
