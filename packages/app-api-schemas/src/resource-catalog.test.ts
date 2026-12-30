import { describe, expect, it } from 'vitest';
import { supplyReadSet } from '../test-support/supply.js';
import {
  CreateMcpConfigRequestSchema,
  DecideSkillCandidateRequestSchema,
  ImportPluginRequestSchema,
  ImportSkillRequestSchema,
  SubmitSkillCandidateRequestSchema,
} from './index.js';

const requestId = '11111111-1111-4111-8111-111111111111';
const digest = `sha256:${'d'.repeat(64)}`;
const tree = [{ kind: 'file' as const, path: 'SKILL.md', contentBase64: 'IyBTa2lsbAo=' }];

describe('resource catalog request and configuration schemas', () => {
  it('requires exactly one of uploaded tree or ecosystem source on ImportSkillRequestSchema and forbids source selectors without source', () => {
    const fromTree = ImportSkillRequestSchema.parse({
      displayName: 'Deploy Helper',
      expectedReadSet: supplyReadSet(null),
      id: 'deploy-helper',
      requestId,
      tree,
    });
    expect(fromTree.activate).toBe(true);

    const fromSource = ImportSkillRequestSchema.parse({
      activate: false,
      displayName: 'Deploy Helper',
      expectedReadSet: supplyReadSet(1),
      requestId,
      source: 'https://example.com/skills.git',
      sourceSubpath: 'skills/deploy',
      sourceSkillName: 'deploy-helper',
    });
    expect(fromSource.activate).toBe(false);

    for (const invalid of [
      {
        displayName: 'Deploy Helper',
        expectedReadSet: supplyReadSet(null),
        requestId,
      },
      {
        displayName: 'Deploy Helper',
        expectedReadSet: supplyReadSet(null),
        requestId,
        tree,
        source: 'https://example.com/skills.git',
      },
      {
        displayName: 'Deploy Helper',
        expectedReadSet: supplyReadSet(null),
        requestId,
        tree,
        sourceSubpath: 'skills/deploy',
      },
      {
        displayName: 'Deploy Helper',
        expectedReadSet: supplyReadSet(null),
        requestId,
        tree,
        sourceSkillName: 'deploy-helper',
      },
      {
        displayName: 'Deploy Helper',
        expectedReadSet: supplyReadSet(null),
        id: 'Invalid_Slug',
        requestId,
        tree,
      },
    ]) {
      expect(ImportSkillRequestSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('refuses HTTP MCP declarations with missing or credential-bearing endpoints in CreateMcpConfigRequestSchema', () => {
    const validHttp = {
      allowedTools: ['search'],
      declaration: {
        kind: 'http',
        endpoint: 'https://example.com/v1',
      },
      displayName: 'Example MCP',
      expectedReadSet: supplyReadSet(null),
      id: 'example-mcp',
      requestId,
    };
    expect(CreateMcpConfigRequestSchema.parse(validHttp).id).toBe('example-mcp');

    for (const invalidDeclaration of [
      { kind: 'http' },
      { kind: 'http', endpoint: 'https://FAKE_user:FAKE_pass@example.com/v1' },
      { kind: 'http', endpoint: 'ftp://example.com/v1' },
      { kind: 'http', endpoint: 'not-a-url' },
    ]) {
      expect(
        CreateMcpConfigRequestSchema.safeParse({
          ...validHttp,
          declaration: invalidDeclaration,
        }).success
      ).toBe(false);
    }
  });

  it('enforces sha256 digests, summary bounds, and catalog slug remapping on skill candidate and plugin import requests', () => {
    expect(
      SubmitSkillCandidateRequestSchema.parse({
        baseDigest: null,
        expectedReadSet: supplyReadSet(2),
        requestId,
        summary: 'Add troubleshooting section',
        tree,
      }).summary
    ).toBe('Add troubleshooting section');

    expect(
      SubmitSkillCandidateRequestSchema.safeParse({
        baseDigest: 'sha256:bad',
        expectedReadSet: supplyReadSet(2),
        requestId,
        summary: 'Add troubleshooting section',
        tree,
      }).success
    ).toBe(false);

    expect(
      DecideSkillCandidateRequestSchema.parse({
        decision: 'promoted',
        expectedCurrentDigest: digest,
        expectedReadSet: supplyReadSet(3),
        requestId,
      }).decision
    ).toBe('promoted');

    expect(
      ImportPluginRequestSchema.parse({
        pluginId: 'team-plugin',
        memberIds: { '@scope/pkg': 'scoped-pkg' },
        expectedReadSet: supplyReadSet(null),
        requestId,
        tree,
      }).install
    ).toBe(true);

    expect(
      ImportPluginRequestSchema.safeParse({
        memberIds: { '@scope/pkg': 'Invalid_Slug' },
        expectedReadSet: supplyReadSet(null),
        requestId,
        tree,
      }).success
    ).toBe(false);
  });
});
