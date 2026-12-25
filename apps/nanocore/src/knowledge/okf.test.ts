import type { KnowledgeOwnerScope } from '@openkit/protocol';
import { allocateEntityId, formatReferenceUri, KnowledgeOwnerScopeSchema } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { serializeKnowledgePageFixture } from '../test-support/knowledge-page.js';

import {
  DEFAULT_SCOPE_KNOWLEDGE_SCHEMA,
  DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT,
  DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION,
  evaluateOkfTrustTier,
  extractOkfSourceReferences,
  isOkfPageStale,
  knowledgeReferenceErrors,
  OKF_PROFILE_KEYS,
  OKF_SNAPSHOT_ID,
  OPENKIT_KNOWLEDGE_PROFILE_VERSION,
  okfPageLifecycleState,
  parseOkfDocument,
  parseScopeKnowledgeSchema,
  REQUIRED_SCOPED_KNOWLEDGE_FEATURES,
  resolveOkfPathField,
  resolveRegisteredKnowledgeSourceReference,
  updateOkfFrontmatter,
  validateKnowledgePageCandidate,
  validateOpenKitKnowledgeProfile,
  validateScopeKnowledgeSchema,
} from './okf.js';

const workspace = KnowledgeOwnerScopeSchema.options[1].parse({
  kind: 'workspace',
  workspaceId: allocateEntityId('ws'),
});

describe('Scope schema descriptive metadata', () => {
  it('reads declared metadata without synthesizing absent retained fields', () => {
    const legacy = parseScopeKnowledgeSchema(
      DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT.replace(/^status:.*\n/m, '')
    );
    expect(legacy.ok).toBe(true);
    for (const field of [
      'status',
      'maintainer',
      'createdAt',
      'updatedAt',
      'extensionPoints',
      'validationRules',
      'reviewRequirements',
    ])
      expect(legacy.schema).not.toHaveProperty(field);
    const parsed = parseScopeKnowledgeSchema(`${DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT}
maintainer: OpenKit
created_at: "2026-10-31T00:00:00.000Z"
updated_at: "2026-10-31T00:00:00.000Z"
extension_points: [allowed_types, allowed_statuses, allowed_review_states, allowed_sensitivities, allowed_freshness]
validation_rules: [${OPENKIT_KNOWLEDGE_PROFILE_VERSION}]
review_requirements: [active_retrieval, required_fields, sensitivity, source_reference_shape, review_rules]
future_description: {label: preserved authored annotation}
`);
    expect(parsed).toMatchObject({
      ok: true,
      schema: {
        status: 'active',
        maintainer: 'OpenKit',
        createdAt: '2026-10-31T00:00:00.000Z',
        updatedAt: '2026-10-31T00:00:00.000Z',
        extensionPoints: [
          'allowed_types',
          'allowed_statuses',
          'allowed_review_states',
          'allowed_sensitivities',
          'allowed_freshness',
        ],
        validationRules: [OPENKIT_KNOWLEDGE_PROFILE_VERSION],
        reviewRequirements: [
          'active_retrieval',
          'required_fields',
          'sensitivity',
          'source_reference_shape',
          'review_rules',
        ],
      },
    });
    expect(parsed.schema).not.toHaveProperty('future_description');
  });

  it.each([
    'status: 7',
    'maintainer: 7',
    'created_at: not-a-timestamp',
    'updated_at: null',
    'extension_points: [required_fields]',
    'validation_rules: [unimplemented-rule]',
    'review_requirements: [active_retrieval, required_fields, sensitivity, source_reference_shape]',
    'review_requirements: []',
  ])('refuses malformed or unsupported declared schema metadata: %s', (declaration) => {
    const text = DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT.replace(/^status:.*\n/m, '');
    expect(parseScopeKnowledgeSchema(`${text}\n${declaration}\n`).ok).toBe(false);
  });
});

describe('parseOkfDocument (OKF 0.3)', () => {
  it('parses an OKF 0.3 concept document using YAML 1.2 core schema (yes/no stay strings)', () => {
    const parsed = parseOkfDocument({
      path: 'knowledge/pages/release.md',
      content: [
        '---',
        'type: "KnowledgePage"',
        'title: "Release notes"',
        'sources:',
        '  - resource: https://example.com/a',
        '  - resource: https://example.com/b',
        'country: no',
        'confirm_word: yes',
        '---',
        'The release is ready.',
        '',
      ].join('\n'),
    });

    expect(parsed.ok).toBe(true);
    expect(parsed.document).toMatchObject({
      body: 'The release is ready.\n',
      frontmatter: {
        type: 'KnowledgePage',
        title: 'Release notes',
        sources: [{ resource: 'https://example.com/a' }, { resource: 'https://example.com/b' }],
        country: 'no',
        confirm_word: 'yes',
      },
      conceptId: 'release',
    });
  });

  it('rejects non-reserved concept documents without a type field', () => {
    const parsed = parseOkfDocument({
      path: 'knowledge/pages/no-type.md',
      content: ['---', 'title: "No type"', '---', 'Body'].join('\n'),
    });

    expect(parsed.ok).toBe(false);
    expect(parsed.errors).toContainEqual(
      expect.objectContaining({
        code: 'okf.missing_type',
        field: 'type',
      })
    );
  });

  it('Case 19: preserves unknown keys at top level and inside sources, generated, verified, and index.md across edits', () => {
    const content = [
      '---',
      'type: Attested Computation',
      'sources:',
      '  - id: policy',
      '    resource: https://example.com/policy',
      '    x-acme-source-rank: 42',
      'generated: { by: reference_agent/model, at: "2026-09-06T00:00:00Z", x-acme-run: r7 }',
      'verified: { by: human:reviewer, at: "2026-09-06T01:00:00Z", x-acme-ticket: T-12 }',
      'parameters:',
      '  - { name: year, type: integer, required: true }',
      'executor:',
      '  resource: /references/run.md',
      '  receipt: [job_id, result]',
      'attester:',
      '  resource: /references/attest.ts',
      'unknown_metadata:',
      '  confidence: 0.75',
      '  enabled: true',
      '---',
      '# Computation',
      '',
      '```sql',
      'SELECT 1',
      '```',
      '',
    ].join('\n');
    const parsed = parseOkfDocument({ path: 'knowledge/pages/computation.md', content });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.document.frontmatter).toMatchObject({
      sources: [{ id: 'policy', resource: 'https://example.com/policy', 'x-acme-source-rank': 42 }],
      generated: { by: 'reference_agent/model', at: '2026-09-06T00:00:00Z', 'x-acme-run': 'r7' },
      verified: { by: 'human:reviewer', at: '2026-09-06T01:00:00Z', 'x-acme-ticket': 'T-12' },
      unknown_metadata: { confidence: 0.75, enabled: true },
    });

    const updated = updateOkfFrontmatter({
      path: 'knowledge/pages/computation.md',
      content,
      updates: { title: 'Revenue computation' },
    });
    const reparsed = parseOkfDocument({ path: 'knowledge/pages/computation.md', content: updated });
    expect(reparsed.ok && reparsed.document.frontmatter).toMatchObject({
      title: 'Revenue computation',
      sources: [{ id: 'policy', resource: 'https://example.com/policy', 'x-acme-source-rank': 42 }],
      generated: { by: 'reference_agent/model', at: '2026-09-06T00:00:00Z', 'x-acme-run': 'r7' },
      verified: { by: 'human:reviewer', at: '2026-09-06T01:00:00Z', 'x-acme-ticket': 'T-12' },
      unknown_metadata: { confidence: 0.75, enabled: true },
    });
    expect(reparsed.document?.body).toBe(parsed.document.body);

    // Bundle-root index.md keeps title, description, license, and unknown keys through edits.
    const indexContent = [
      '---',
      'okf_version: "0.3"',
      'title: Acme retail analytics',
      'description: Tables and metrics.',
      'license: CC-BY-4.0',
      'x-acme-owner: data-platform',
      '---',
      '# Knowledge',
      '',
    ].join('\n');
    const parsedIndex = parseOkfDocument({
      path: 'knowledge/pages/index.md',
      content: indexContent,
    });
    expect(parsedIndex.ok).toBe(true);
    const updatedIndex = updateOkfFrontmatter({
      path: 'knowledge/pages/index.md',
      content: indexContent,
      updates: {},
      body: '# Knowledge\n\n* [Page](page.md)\n',
    });
    const reparsedIndex = parseOkfDocument({
      path: 'knowledge/pages/index.md',
      content: updatedIndex,
    });
    expect(reparsedIndex.ok && reparsedIndex.document.frontmatter).toEqual({
      okf_version: '0.3',
      title: 'Acme retail analytics',
      description: 'Tables and metrics.',
      license: 'CC-BY-4.0',
      'x-acme-owner': 'data-platform',
    });
  });

  it('Case 20: accepts unknown newer okf_version best-effort on bundle-root index.md', () => {
    const newer = parseOkfDocument({
      path: 'knowledge/pages/index.md',
      content: [
        '---',
        'okf_version: "0.4"',
        'title: Future bundle',
        'future_index_extension: { version: 4 }',
        '---',
        '# Future',
        '',
      ].join('\n'),
    });
    expect(newer.ok).toBe(true);
    expect(newer.document?.frontmatter).toMatchObject({
      okf_version: '0.4',
      title: 'Future bundle',
      future_index_extension: { version: 4 },
    });
  });

  it('accepts a type-only unknown concept as base OKF-compatible input', () => {
    const parsed = parseOkfDocument({
      path: 'knowledge/pages/external.md',
      content: ['---', 'type: Vendor Extension', '---', 'External body.'].join('\n'),
    });

    expect(parsed).toMatchObject({
      ok: true,
      document: { frontmatter: { type: 'Vendor Extension' } },
    });
  });

  it.each([
    ['malformed YAML', ['---', 'type: [broken', '---', 'Body'].join('\n'), 'okf.invalid_yaml'],
    ['duplicate keys', ['---', 'type: A', 'type: B', '---', 'Body'].join('\n'), 'okf.invalid_yaml'],
    [
      'custom YAML tags',
      ['---', 'type: !custom KnowledgePage', '---', 'Body'].join('\n'),
      'okf.custom_yaml_tag',
    ],
    [
      'non-string mapping keys',
      ['---', 'type: KnowledgePage', '? [nested, key]', ': value', '---', 'Body'].join('\n'),
      'okf.non_string_key',
    ],
    [
      'cyclic aliases',
      ['---', 'type: KnowledgePage', 'cycle: &cycle', '  self: *cycle', '---', 'Body'].join('\n'),
      'okf.cyclic_frontmatter',
    ],
  ])('rejects %s', (_name, content, code) => {
    const parsed = parseOkfDocument({ path: 'knowledge/pages/invalid.md', content });

    expect(parsed.ok).toBe(false);
    expect(parsed.errors).toContainEqual(expect.objectContaining({ code }));
  });

  it('does not echo malformed YAML source content in diagnostics', () => {
    const parsed = parseOkfDocument({
      path: 'knowledge/pages/malformed-secret.md',
      content: ['---', 'type: [sk-FAKE_c3e7', '---', 'Body'].join('\n'),
    });

    expect(parsed.ok).toBe(false);
    expect(JSON.stringify(parsed.errors)).not.toContain('sk-FAKE_c3e7');
    expect(parsed.errors).toContainEqual({
      code: 'okf.invalid_yaml',
      message: 'OKF YAML is invalid.',
    });
  });

  it('bounds YAML alias expansion', () => {
    const aliases = Array.from({ length: 101 }, () => '*value').join(', ');
    const parsed = parseOkfDocument({
      path: 'knowledge/pages/aliases.md',
      content: [
        '---',
        'type: KnowledgePage',
        'value: &value [one, two]',
        `copies: [${aliases}]`,
        '---',
        'Body',
      ].join('\n'),
    });

    expect(parsed.ok).toBe(false);
    expect(parsed.errors).toContainEqual(expect.objectContaining({ code: 'okf.alias_limit' }));
  });

  it('validates index and log reserved-file structures at any depth', () => {
    expect(
      parseOkfDocument({
        path: 'knowledge/pages/index.md',
        content: ['---', 'okf_version: "0.3"', '---', '# Knowledge', '', '* [Area](area/)'].join(
          '\n'
        ),
      }).ok
    ).toBe(true);
    expect(
      parseOkfDocument({
        path: 'knowledge/pages/area/index.md',
        content: ['# Area', '', '* [Concept](concept.md)'].join('\n'),
      }).ok
    ).toBe(true);
    expect(
      parseOkfDocument({
        path: 'knowledge/pages/area/log.md',
        content: [
          '# Directory Update Log',
          '',
          '## 2026-09-06',
          '* **Update**: Added a concept.',
        ].join('\n'),
      }).ok
    ).toBe(true);

    expect(
      parseOkfDocument({
        path: 'knowledge/pages/area/index.md',
        content: ['---', 'okf_version: "0.3"', '---', '# Area'].join('\n'),
      }).errors
    ).toContainEqual(expect.objectContaining({ code: 'okf.reserved_frontmatter' }));
    expect(
      parseOkfDocument({
        path: 'area/index.md',
        content: ['---', 'okf_version: "0.3"', '---', '# Area'].join('\n'),
      }).errors
    ).toContainEqual(expect.objectContaining({ code: 'okf.reserved_frontmatter' }));
    expect(
      parseOkfDocument({
        path: 'area\\index.md',
        content: ['---', 'okf_version: "0.3"', '---', '# Area'].join('\n'),
      }).errors
    ).toContainEqual(expect.objectContaining({ code: 'okf.reserved_frontmatter' }));
    expect(
      parseOkfDocument({
        path: 'knowledge/pages/log.md',
        content: ['# Directory Update Log', '', '## September 6', '* Updated.'].join('\n'),
      }).errors
    ).toContainEqual(expect.objectContaining({ code: 'okf.invalid_log_structure' }));
    expect(
      parseOkfDocument({
        path: 'knowledge/pages/log.md',
        content: [
          '# Directory Update Log',
          '',
          '## 2026-09-06',
          '* Updated.',
          '## 2026-09-05',
        ].join('\n'),
      }).errors
    ).toContainEqual(expect.objectContaining({ code: 'okf.invalid_log_structure' }));
    expect(
      parseOkfDocument({ path: 'knowledge/pages/empty/index.md', content: '# Empty section' }).ok
    ).toBe(true);
    expect(
      parseOkfDocument({ path: 'knowledge/pages/broken/index.md', content: 'No section heading' })
        .errors
    ).toContainEqual(expect.objectContaining({ code: 'okf.invalid_index_structure' }));
    expect(
      parseOkfDocument({
        path: 'knowledge/pages/index.md',
        content: ['---', 'okf_version: "not-a-version"', '---', '# Knowledge'].join('\n'),
      }).errors
    ).toContainEqual(expect.objectContaining({ code: 'okf.invalid_index_frontmatter' }));
    expect(
      parseOkfDocument({
        path: 'knowledge/pages/index.md',
        content: ['---', 'okf_version: "0.3"', 'title: 42', '---', '# Knowledge'].join('\n'),
      }).errors
    ).toContainEqual(
      expect.objectContaining({ code: 'okf.invalid_index_frontmatter', field: 'title' })
    );
  });
});

describe('OKF 0.3 trust tiers, staleness, path resolution, and timestamps', () => {
  it('computes trust tiers strictly from verified[].at >= generated.at and never projects x-openkit-review-state', () => {
    const acceptedOnly = governedPage({});
    expect(acceptedOnly.ok).toBe(true);
    if (!acceptedOnly.ok) return;
    // x-openkit-review-state: "accepted" does NOT confer OKF human-reviewed trust tier.
    expect(evaluateOkfTrustTier(acceptedOnly.document)).toBe('unverified');

    const staleVerified = governedPage({
      extra: ['verified: { by: "human:alice", at: "2026-07-06" }'],
    });
    expect(staleVerified.ok && evaluateOkfTrustTier(staleVerified.document)).toBe('unverified');

    const machineCurrent = governedPage({
      extra: [
        'verified:',
        '  - { by: "human:alice", at: "2026-07-06T23:59:59Z" }',
        '  - { by: "process:nightly", at: "2026-07-07T00:00:00Z" }',
      ],
    });
    expect(machineCurrent.ok && evaluateOkfTrustTier(machineCurrent.document)).toBe(
      'machine-confirmed'
    );

    const humanCurrent = governedPage({
      extra: [
        'verified:',
        '  - { by: "team:finance", at: "2026-07-08" }',
        '  - { by: "human:alice", at: "2026-07-08" }',
      ],
    });
    expect(humanCurrent.ok && evaluateOkfTrustTier(humanCurrent.document)).toBe('human-reviewed');
  });

  it('treats x-openkit-freshness: stale, past stale_after, and unparsable stale_after as stale', () => {
    const now = Date.parse('2026-07-10T00:00:00Z');
    const fresh = governedPage({ extra: ['stale_after: "2026-07-11"'] });
    const expired = governedPage({ extra: ['stale_after: "2026-07-10"'] });
    const malformed = governedPage({ extra: ['stale_after: "not-a-date"'] });
    const markedStale = governedPage({ freshness: 'stale' });

    expect(fresh.ok && isOkfPageStale(fresh.document, now)).toBe(false);
    expect(expired.ok && isOkfPageStale(expired.document, now)).toBe(true);
    expect(malformed.ok && isOkfPageStale(malformed.document, now)).toBe(true);
    expect(markedStale.ok && isOkfPageStale(markedStale.document, now)).toBe(true);
  });

  it('resolves path fields relative to file, from leading /, rejects root escapes, and supports 0.2 root fallback only for 0.2/unversioned bundles', () => {
    const bundlePaths = new Set(['metrics/revenue.md', 'tables/orders.md']);
    expect(
      resolveOkfPathField({
        documentPath: 'metrics/margin.md',
        value: './revenue.md',
        bundleOkfVersion: '0.3',
        bundlePaths,
      })
    ).toEqual({ kind: 'local', path: 'metrics/revenue.md', fallbackFromV02: false });
    expect(
      resolveOkfPathField({
        documentPath: 'metrics/margin.md',
        value: '/tables/orders.md',
        bundleOkfVersion: '0.3',
        bundlePaths,
      })
    ).toEqual({ kind: 'local', path: 'tables/orders.md', fallbackFromV02: false });
    expect(
      resolveOkfPathField({
        documentPath: 'metrics/margin.md',
        value: '../../raw/secret.txt',
        bundleOkfVersion: '0.3',
        bundlePaths,
      })
    ).toEqual({ kind: 'external', escapesRoot: true });
    expect(
      resolveOkfPathField({
        documentPath: 'metrics/margin.md',
        value: 'tables/orders.md',
        bundleOkfVersion: '0.2',
        bundlePaths,
      })
    ).toEqual({ kind: 'local', path: 'tables/orders.md', fallbackFromV02: true });
    expect(
      resolveOkfPathField({
        documentPath: 'metrics/margin.md',
        value: 'tables/orders.md',
        bundleOkfVersion: '0.3',
        bundlePaths,
      })
    ).toEqual({ kind: 'local', path: 'metrics/tables/orders.md', fallbackFromV02: false });
  });

  it('accepts RFC 3339 date-only timestamps and bare single-item sources mapping per OKF 0.3', () => {
    const parsed = governedPage({
      generatedYaml: '{ by: "human:alice", at: "2026-07-07" }',
      sourcesYaml:
        '{ resource: "https://example.com/spec", id: "spec", last_modified: "2026-07-01" }',
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(validateOpenKitKnowledgeProfile(parsed.document).errors).toEqual([]);
    expect(extractOkfSourceReferences(parsed.document)).toEqual(['https://example.com/spec']);
  });
});

describe('registered Knowledge Source identity', () => {
  const sourceId = 'ks_01890f3e-0000-7000-8000-000000000001';
  const digest = `sha256:${'a'.repeat(64)}`;
  const registered = new Map([[sourceId, digest]]);

  it('resolves canonical source ids and exact digest pins through the source owner', () => {
    expect(resolveRegisteredKnowledgeSourceReference(`source:${sourceId}`, registered)).toEqual({
      targetId: sourceId,
      resolved: true,
    });
    expect(
      resolveRegisteredKnowledgeSourceReference(`source:${sourceId}@${digest}`, registered)
    ).toEqual({
      targetId: sourceId,
      resolved: true,
    });
    expect(
      resolveRegisteredKnowledgeSourceReference(
        `source:${sourceId}@sha256:${'b'.repeat(64)}`,
        registered
      )
    ).toEqual({
      targetId: sourceId,
      resolved: false,
    });
  });

  it('refuses old versions, wrong kinds and malformed pins without unpinned fallback', () => {
    for (const reference of [
      `source:${sourceId.replace('-7000-', '-4000-')}`,
      `source:${sourceId.replace('ks_', 'ws_')}`,
      `source:${sourceId}@sha256:short`,
      `source:${sourceId}@${digest}\n`,
      `source:${sourceId}%40${digest}`,
    ]) {
      expect(resolveRegisteredKnowledgeSourceReference(reference, registered)).toEqual({
        targetId: null,
        resolved: false,
      });
    }
  });
});

describe('knowledgeReferenceErrors', () => {
  const pageScopeId = `page/workspace/${workspace.workspaceId}/${allocateEntityId('kb')}`;
  const objectId = 'group/日本語 % note';
  const local = formatReferenceUri({ scopeId: pageScopeId, objectId });
  const pin = `sha256:${'1'.repeat(64)}`;

  /** Validates one exact page reference with independently supplied scope and pin evidence. */
  function errors(reference: string, verified = false, scopeId: string | undefined = pageScopeId) {
    const parsed = parseOkfDocument({
      path: 'a.md',
      content: `---\ntype: KnowledgePage\nsources: ${JSON.stringify([{ resource: reference }])}\n---\nBody`,
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error('Invalid reference fixture.');
    return knowledgeReferenceErrors(
      parsed.document,
      new Map(),
      new Set([objectId]),
      new Set(verified ? [reference] : []),
      scopeId
    );
  }

  it('resolves canonical nested page identities only in the admitted owner and base', () => {
    expect(errors(local)).toEqual([]);
    for (const scopeId of [
      `page/workspace/${allocateEntityId('ws')}/${pageScopeId.split('/').at(-1)}`,
      `page/workspace/${workspace.workspaceId}/${allocateEntityId('kb')}`,
      pageScopeId.replace('page/', 'raw/'),
    ]) {
      expect(errors(formatReferenceUri({ scopeId, objectId }), true)).toContainEqual(
        expect.objectContaining({ code: 'reference.unresolved_knowledge' })
      );
    }
    expect(errors(local, true, '')).not.toEqual([]);
  });

  it('does not infer a page scope from a verified-reference set', () => {
    const parsed = parseOkfDocument({
      path: 'a.md',
      content: `---\ntype: KnowledgePage\nsources: ${JSON.stringify([{ resource: local }])}\n---\nBody`,
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error('Invalid reference fixture.');
    expect(
      knowledgeReferenceErrors(parsed.document, new Map(), new Set([objectId]), new Set([local]))
    ).toContainEqual(expect.objectContaining({ code: 'reference.unresolved_knowledge' }));
    expect(
      knowledgeReferenceErrors(parsed.document, new Map(), new Set(), new Set([local]), pageScopeId)
    ).toContainEqual(expect.objectContaining({ code: 'reference.unresolved_knowledge' }));
  });

  it('requires exact page pin proof and rejects legacy or malformed page strings', () => {
    const pinned = formatReferenceUri({ scopeId: pageScopeId, objectId }, pin);
    expect(errors(pinned)).not.toEqual([]);
    expect(errors(pinned, true)).toEqual([]);
    for (const reference of [`knowledge:${objectId}`, `${local}@sha256:bad`]) {
      expect(errors(reference, true)).not.toEqual([]);
    }
  });

  it('checks registered-source pins against the registry even when a closed proof is supplied', () => {
    const reference = `source:ks_00000000-0000-7e28-9211-1f67fd14ca84@sha256:${'0'.repeat(64)}`;
    const parsed = parseOkfDocument({
      path: 'knowledge/pages/digest-reference.md',
      content: [
        '---',
        'type: "KnowledgePage"',
        `sources: ${JSON.stringify([{ resource: reference }])}`,
        '---',
        'Body',
      ].join('\n'),
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }

    expect(
      knowledgeReferenceErrors(
        parsed.document,
        new Map([['ks_00000000-0000-7e28-9211-1f67fd14ca84', null]]),
        new Set()
      )
    ).toContainEqual(expect.objectContaining({ code: 'reference.unresolved_source' }));
    expect(
      knowledgeReferenceErrors(parsed.document, new Map(), new Set(), new Set([reference]))
    ).toContainEqual(expect.objectContaining({ code: 'reference.unresolved_source' }));
    expect(
      knowledgeReferenceErrors(
        parsed.document,
        new Map([['ks_00000000-0000-7e28-9211-1f67fd14ca84', `sha256:${'0'.repeat(64)}`]]),
        new Set()
      )
    ).toEqual([]);
  });
});

describe('validateOpenKitKnowledgeProfile (v2)', () => {
  it('marks a governed stable knowledge page as OpenKit profile valid', () => {
    const parsed = governedPage({});
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const report = validateOpenKitKnowledgeProfile(parsed.document);
    expect(report).toEqual({
      okfSnapshot: OKF_SNAPSHOT_ID,
      profileVersion: OPENKIT_KNOWLEDGE_PROFILE_VERSION,
      conformance: 'OpenKit-profile-valid',
      errors: [],
    });

    // Committee point 10 / Case 19: unknown x-openkit-* keys are accepted on write and kept through edits.
    const withFutureOpenKitKey = governedPage({
      extra: ['x-openkit-omni-tag: "kept-across-edit"'],
    });
    expect(withFutureOpenKitKey.ok).toBe(true);
    if (!withFutureOpenKitKey.ok) return;
    expect(validateScopeKnowledgeSchema(withFutureOpenKitKey.document)).toMatchObject({
      conformance: 'scope-schema-valid',
      errors: [],
    });
    const edited = updateOkfFrontmatter({
      path: 'knowledge/pages/status.md',
      content: withFutureOpenKitKey.document
        ? `---\n${stringify(withFutureOpenKitKey.document.frontmatter)}---\n${withFutureOpenKitKey.document.body}`
        : '',
      updates: { title: 'Updated title' },
    });
    const reparsed = parseOkfDocument({ path: 'knowledge/pages/status.md', content: edited });
    expect(reparsed.ok && reparsed.document.frontmatter['x-openkit-omni-tag']).toBe(
      'kept-across-edit'
    );
  });

  it('rejects missing required profile fields and secret-like fields', () => {
    const parsed = parseOkfDocument({
      path: 'knowledge/pages/unsafe.md',
      content: [
        '---',
        'type: "KnowledgePage"',
        'title: "Unsafe page"',
        'status: "stable"',
        'sources: []',
        `${OKF_PROFILE_KEYS.schemaVersion}: ${JSON.stringify(DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION)}`,
        `${OKF_PROFILE_KEYS.scope}: ${JSON.stringify(workspace)}`,
        `${OKF_PROFILE_KEYS.requiredFeatures}: ${JSON.stringify(REQUIRED_SCOPED_KNOWLEDGE_FEATURES)}`,
        `${OKF_PROFILE_KEYS.reviewState}: "accepted"`,
        `${OKF_PROFILE_KEYS.sensitivity}: "normal"`,
        `${OKF_PROFILE_KEYS.freshness}: "unknown"`,
        'api_token: "sk-secret"',
        '---',
        'Unsafe body.',
      ].join('\n'),
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const report = validateOpenKitKnowledgeProfile(parsed.document);
    expect(report.conformance).toBe('OKF-compatible');
    expect(report.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'profile.missing_required_field', field: 'generated' }),
        expect.objectContaining({ code: 'profile.secret_like_field', field: 'frontmatter' }),
      ])
    );
  });

  it.each(['draft', 'stable', 'deprecated'] as const)(
    'accepts portable OKF 0.3 status %s and maps superseded_by cleanly',
    (status) => {
      const parsed = governedPage({
        status,
        ...(status === 'deprecated' ? { extra: ['superseded_by: /replacement.md'] } : {}),
      });
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(validateOpenKitKnowledgeProfile(parsed.document).errors).toEqual([]);
      expect(okfPageLifecycleState(parsed.document)).toBe(
        status === 'draft' ? 'draft' : status === 'stable' ? 'active' : 'superseded'
      );
    }
  );

  it('refuses superseded_by on non-deprecated pages and local path escapes on superseded_by and sources', () => {
    const onStable = governedPage({
      status: 'stable',
      extra: ['superseded_by: /replacement.md'],
    });
    expect(onStable.ok && validateOpenKitKnowledgeProfile(onStable.document).errors).toContainEqual(
      expect.objectContaining({ code: 'profile.invalid_superseded_by', field: 'superseded_by' })
    );

    const escapeSuperseded = governedPage({
      status: 'deprecated',
      extra: ['superseded_by: ../../outside.md'],
    });
    expect(
      escapeSuperseded.ok && validateOpenKitKnowledgeProfile(escapeSuperseded.document).errors
    ).toContainEqual(
      expect.objectContaining({ code: 'okf.path_escapes_bundle_root', field: 'superseded_by' })
    );

    const escapeSource = governedPage({
      sourcesYaml: '[{ resource: "../../raw/secret.txt" }]',
    });
    expect(
      escapeSource.ok && validateOpenKitKnowledgeProfile(escapeSource.document).errors
    ).toContainEqual(
      expect.objectContaining({ code: 'okf.path_escapes_bundle_root', field: 'sources' })
    );
  });

  it.each([
    ['type', null, 'profile.invalid_string_field'],
    ['title', [], 'profile.invalid_string_field'],
    [OKF_PROFILE_KEYS.schemaVersion, 2, 'profile.invalid_string_field'],
    ['status', null, 'profile.invalid_string_field'],
    ['status', 'paused', 'profile.invalid_status'],
    [OKF_PROFILE_KEYS.scope, {}, 'profile.invalid_scope'],
    [OKF_PROFILE_KEYS.reviewState, false, 'profile.invalid_string_field'],
    [OKF_PROFILE_KEYS.reviewState, 'unreviewed', 'profile.invalid_review_state'],
    [OKF_PROFILE_KEYS.sensitivity, 1, 'profile.invalid_string_field'],
    [OKF_PROFILE_KEYS.freshness, [], 'profile.invalid_string_field'],
    [OKF_PROFILE_KEYS.freshness, 'current', 'profile.invalid_freshness'],
    ['generated', {}, 'profile.invalid_generated'],
    ['generated', { by: 'human:a', at: '2026-07-07T00:00:00' }, 'profile.invalid_timestamp'],
  ] as const)('rejects invalid governed field %s', (field, value, code) => {
    const parsed = governedPage({});
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const document = {
      ...parsed.document,
      frontmatter: { ...parsed.document.frontmatter, [field]: value },
    };
    expect(validateOpenKitKnowledgeProfile(document).errors).toContainEqual(
      expect.objectContaining({ code })
    );
  });

  it('requires every sources member to declare a non-empty string resource', () => {
    const parsed = governedPage({ sourcesYaml: '["https://example.com", { title: "missing" }]' });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(extractOkfSourceReferences(parsed.document)).toBeNull();
    expect(validateOpenKitKnowledgeProfile(parsed.document).errors).toContainEqual(
      expect.objectContaining({ code: 'profile.invalid_sources' })
    );
    expect(knowledgeReferenceErrors(parsed.document, new Map(), new Set())).toEqual([]);
  });

  it('accepts ordinary frontmatter values without changing their content', () => {
    const parsed = governedPage({
      title: 'Token budget',
      extra: [
        'metadata:',
        '  description: "Password reset instructions"',
        '  provenance:',
        '    - label: "Private key cryptography"',
        '    - notes:',
        '        - "API key documentation"',
        '        - "Secret sharing research"',
      ],
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const original = structuredClone(parsed.document);
    expect(validateScopeKnowledgeSchema(parsed.document)).toMatchObject({
      conformance: 'scope-schema-valid',
      errors: [],
    });
    expect(parsed.document).toEqual(original);
  });

  it('rejects secret-like field names recursively through mappings and arrays', () => {
    const secretFieldCanary = 'api_token_canary_do_not_echo';
    const secretValuePathCanary = 'value_path_canary_do_not_echo';
    const parsed = governedPage({
      extra: [
        'metadata:',
        '  provenance:',
        '    - label: safe',
        `    - ${secretFieldCanary}: concealed`,
        `  ${secretValuePathCanary}:`,
        '    - ordinary',
        '    - details:',
        '        password: concealed',
      ],
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const errors = validateOpenKitKnowledgeProfile(parsed.document).errors;
    expect(errors).toHaveLength(2);
    expect(JSON.stringify(errors)).not.toContain(secretFieldCanary);
    expect(JSON.stringify(errors)).not.toContain(secretValuePathCanary);
  });

  it('allows extension types declared by the v2 scope schema', () => {
    const schema = parseScopeKnowledgeSchema(
      [
        `schema_version: ${JSON.stringify(DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION)}`,
        'status: "active"',
        'allowed_types: ["KnowledgePage", "RepoConvention"]',
        'allowed_statuses: ["stable"]',
        'allowed_review_states: ["accepted"]',
        'allowed_sensitivities: ["normal"]',
        'allowed_freshness: ["unknown"]',
        '',
      ].join('\n')
    );
    const parsed = governedPage({ type: 'RepoConvention' });
    expect(schema.ok).toBe(true);
    expect(parsed.ok).toBe(true);
    if (!schema.ok || !parsed.ok) return;
    expect(validateScopeKnowledgeSchema(parsed.document, schema.schema)).toMatchObject({
      conformance: 'scope-schema-valid',
      errors: [],
    });
  });
});

function governedPage(input: {
  type?: string;
  title?: string;
  status?: 'draft' | 'stable' | 'deprecated';
  freshness?: 'evergreen' | 'stale' | 'unknown';
  sourcesYaml?: string;
  generatedYaml?: string;
  extra?: readonly string[];
}) {
  return parseOkfDocument({
    path: 'knowledge/pages/status.md',
    content: [
      '---',
      `type: ${JSON.stringify(input.type ?? 'KnowledgePage')}`,
      `title: ${JSON.stringify(input.title ?? 'Status page')}`,
      `status: ${JSON.stringify(input.status ?? 'stable')}`,
      `sources: ${input.sourcesYaml ?? '[]'}`,
      `generated: ${input.generatedYaml ?? '{ by: "human:fixture", at: "2026-07-07T00:00:00.000Z" }'}`,
      `${OKF_PROFILE_KEYS.schemaVersion}: ${JSON.stringify(DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION)}`,
      `${OKF_PROFILE_KEYS.scope}: ${JSON.stringify(workspace)}`,
      `${OKF_PROFILE_KEYS.requiredFeatures}: ${JSON.stringify(REQUIRED_SCOPED_KNOWLEDGE_FEATURES)}`,
      `${OKF_PROFILE_KEYS.reviewState}: "accepted"`,
      `${OKF_PROFILE_KEYS.sensitivity}: "normal"`,
      `${OKF_PROFILE_KEYS.freshness}: ${JSON.stringify(input.freshness ?? 'unknown')}`,
      ...(input.extra ?? []),
      '---',
      'Status body.',
      '',
    ].join('\n'),
  });
}

describe('governed core semantics', () => {
  it.each([
    [OKF_PROFILE_KEYS.reviewState, 'allowedReviewStates', 'profile.invalid_review_state'],
    [OKF_PROFILE_KEYS.sensitivity, 'allowedSensitivities', 'profile.invalid_sensitivity'],
    [OKF_PROFILE_KEYS.freshness, 'allowedFreshness', 'profile.invalid_freshness'],
  ] as const)(
    'rejects unknown %s even when a custom schema permits it',
    (field, schemaField, code) => {
      const parsed = governedPage({});
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) throw new Error('Expected a valid generic fixture.');
      const document = {
        ...parsed.document,
        frontmatter: { ...parsed.document.frontmatter, [field]: 'future-authority' },
      };
      expect(
        parseOkfDocument({
          path: 'external.md',
          content: `---\ntype: DomainNote\n${field}: future-authority\n---\nExternal body.`,
        }).ok
      ).toBe(true);
      expect(validateOpenKitKnowledgeProfile(document).errors).toContainEqual(
        expect.objectContaining({ code, field })
      );
      const report = validateScopeKnowledgeSchema(document, {
        ...DEFAULT_SCOPE_KNOWLEDGE_SCHEMA,
        [schemaField]: ['future-authority'],
      });
      expect(report.conformance).not.toBe('scope-schema-valid');
    }
  );

  it.each([
    'allowed_review_states',
    'allowed_sensitivities',
    'allowed_freshness',
    'allowed_statuses',
  ])('rejects unknown configured governance values in %s before using a schema', (field) => {
    const content = DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT.replace(
      new RegExp(`${field}:.*`),
      `${field}: [future-authority]`
    );
    expect(parseScopeKnowledgeSchema(content).ok).toBe(false);
  });

  it('recognizes restricted sensitivity without widening an existing schema allowlist', () => {
    const parsed = governedPage({});
    if (!parsed.ok) throw new Error('Expected a valid generic fixture.');
    const document = {
      ...parsed.document,
      frontmatter: {
        ...parsed.document.frontmatter,
        [OKF_PROFILE_KEYS.sensitivity]: 'restricted',
      },
    };
    expect(validateOpenKitKnowledgeProfile(document).errors).toEqual([]);
    expect(validateScopeKnowledgeSchema(document).errors).toContainEqual(
      expect.objectContaining({ code: 'scope_schema.sensitivity_not_allowed' })
    );
    expect(
      validateScopeKnowledgeSchema(document, {
        ...DEFAULT_SCOPE_KNOWLEDGE_SCHEMA,
        allowedSensitivities: ['restricted'],
      }).conformance
    ).toBe('scope-schema-valid');
  });
});

const scopes: KnowledgeOwnerScope[] = [
  { kind: 'user', userId: 'usr_00000000-0000-7000-8000-000000000001' },
  { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
  { kind: 'server' },
];

describe('direct human page bytes at the scoped profile boundary', () => {
  it.each(scopes)(
    'serializes exact complete owner $kind with required semantics and no counter',
    (ownerScope) => {
      const content = serializeKnowledgePageFixture(
        {
          title: 'Human note',
          content: 'Exact human text.',
          createdAt: '2026-10-16T00:00:00.000Z',
          updatedAt: '2026-10-16T00:00:00.000Z',
        },
        ownerScope
      );
      const parsed = parseOkfDocument({ path: 'human-note.md', content });
      expect(parsed.ok).toBe(true);
      expect(parsed.document?.frontmatter[OKF_PROFILE_KEYS.scope]).toEqual(ownerScope);
      expect(parsed.document?.frontmatter[OKF_PROFILE_KEYS.requiredFeatures]).toEqual(
        REQUIRED_SCOPED_KNOWLEDGE_FEATURES
      );
      expect(parsed.document?.frontmatter).not.toHaveProperty('openkit_status');
      expect(parsed.document?.frontmatter).not.toHaveProperty('x-openkit-created-at');
      expect(parsed.document?.body).toBe('Exact human text.\n');
      expect(
        validateKnowledgePageCandidate({
          path: 'human-note.md',
          content,
          expectedOwnerScope: ownerScope,
          registeredSources: new Map(),
          knowledgeIds: new Set(['human-note']),
        })
      ).toMatchObject({ conformance: 'scope-schema-valid', errors: [] });
    }
  );
});

const workspaceId = allocateEntityId('ws');
const owner: KnowledgeOwnerScope = { kind: 'workspace', workspaceId };
const subjectUri = formatReferenceUri({
  scopeId: `page/workspace/${workspaceId}/${allocateEntityId('kb')}`,
  objectId: 'facts/release',
});

/** Build canonical input bytes independently from the validator under test. */
function factPage(type: 'Claim' | 'Observation', fields: Record<string, unknown> = {}): string {
  const frontmatter = {
    type,
    title: 'Reusable release understanding',
    status: type === 'Observation' ? 'draft' : 'stable',
    sources: [],
    generated: { by: 'human:fixture', at: '2026-10-18T00:00:00Z' },
    [OKF_PROFILE_KEYS.schemaVersion]: DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION,
    [OKF_PROFILE_KEYS.requiredFeatures]: [...REQUIRED_SCOPED_KNOWLEDGE_FEATURES],
    [OKF_PROFILE_KEYS.scope]: owner,
    [OKF_PROFILE_KEYS.reviewState]: 'user-authored',
    [OKF_PROFILE_KEYS.sensitivity]: 'normal',
    [OKF_PROFILE_KEYS.freshness]: 'unknown',
    ...fields,
  };
  const defined = Object.fromEntries(
    Object.entries(frontmatter).filter(([, value]) => value !== undefined)
  );
  return `---\n${stringify(defined)}---\nThe release cadence is fortnightly.\n`;
}

/** Exercise the public governed-page boundary, with no source or permission substitute. */
function validateFact(content: string) {
  return validateKnowledgePageCandidate({
    path: 'facts/release.md',
    content,
    expectedOwnerScope: owner,
    scopeSchemaText: DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT,
    registeredSources: new Map(),
    knowledgeIds: new Set(),
  });
}

describe('governed Claim and reusable Observation fields', () => {
  it.each([0, 0.75, 1])(
    'preserves numeric Claim confidence %s and descriptive extensions',
    (confidence) => {
      const content = factPage('Claim', {
        [OKF_PROFILE_KEYS.confidence]: confidence,
        custom_annotation: { confidence: 'not an assessment', retained: true },
      });
      expect(validateFact(content)).toMatchObject({
        conformance: 'scope-schema-valid',
        errors: [],
      });
      const parsed = parseOkfDocument({ path: 'facts/release.md', content });
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) throw new Error('The canonical fixture must parse.');
      expect(parsed.document.frontmatter[OKF_PROFILE_KEYS.confidence]).toBe(confidence);
      expect(parsed.document.frontmatter.custom_annotation).toEqual({
        confidence: 'not an assessment',
        retained: true,
      });
    }
  );

  it.each([undefined, null, '0.75', -0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses missing or invalid Claim confidence %s',
    (confidence) => {
      const report = validateFact(factPage('Claim', { [OKF_PROFILE_KEYS.confidence]: confidence }));
      expect(report.errors).toContainEqual(
        expect.objectContaining({ field: OKF_PROFILE_KEYS.confidence })
      );
    }
  );

  it.each(['unresolved', 'resolved'])(
    'retains only conflict-specific Claim state %s',
    (conflictStatus) => {
      expect(
        validateFact(
          factPage('Claim', {
            [OKF_PROFILE_KEYS.confidence]: 0.75,
            [OKF_PROFILE_KEYS.conflictStatus]: conflictStatus,
          })
        )
      ).toMatchObject({
        conformance: 'scope-schema-valid',
        errors: [],
      });
    }
  );

  it.each([
    'none',
    'conflicting',
    'weak_evidence',
    'stale',
    'needs_review',
    'superseded',
    'partially_superseded',
    'unrecognized',
  ])('refuses overloaded or unsupported conflict state %s', (conflictStatus) => {
    for (const type of ['Claim', 'Observation'] as const) {
      const report = validateFact(
        factPage(type, {
          [OKF_PROFILE_KEYS.confidence]: 0.75,
          [OKF_PROFILE_KEYS.conflictStatus]: conflictStatus,
          [OKF_PROFILE_KEYS.subjectRefs]: [subjectUri],
        })
      );
      expect(report.errors).toContainEqual(
        expect.objectContaining({ field: OKF_PROFILE_KEYS.conflictStatus })
      );
    }
  });

  it('keeps freshness, Review, lifecycle and confidence independent from actual conflicts', () => {
    const content = factPage('Claim', {
      [OKF_PROFILE_KEYS.confidence]: 0.1,
      [OKF_PROFILE_KEYS.freshness]: 'stale',
      [OKF_PROFILE_KEYS.reviewState]: 'accepted',
      status: 'deprecated',
      superseded_by: '/facts/new-release.md',
    });
    expect(validateFact(content)).toMatchObject({ conformance: 'scope-schema-valid', errors: [] });
    const parsed = parseOkfDocument({ path: 'facts/release.md', content });
    if (!parsed.ok) throw new Error('The canonical fixture must parse.');
    expect(parsed.document.frontmatter).not.toHaveProperty(OKF_PROFILE_KEYS.conflictStatus);
  });

  it('keeps a reusable Observation non-active without inventing confidence or conflict state', () => {
    const content = factPage('Observation');
    expect(validateFact(content)).toMatchObject({ conformance: 'scope-schema-valid', errors: [] });
    const parsed = parseOkfDocument({ path: 'facts/release.md', content });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error('The canonical fixture must parse.');
    expect(parsed.document.frontmatter.status).toBe('draft');
    expect(parsed.document.frontmatter).not.toHaveProperty(OKF_PROFILE_KEYS.confidence);
    expect(parsed.document.frontmatter).not.toHaveProperty(OKF_PROFILE_KEYS.conflictStatus);
  });

  it.each([undefined, [], [{}]].map((value) => [value]))(
    'requires structured conflict subjects %j',
    (subjectRefs) => {
      const report = validateFact(
        factPage('Observation', {
          [OKF_PROFILE_KEYS.conflictStatus]: 'unresolved',
          [OKF_PROFILE_KEYS.subjectRefs]: subjectRefs,
        })
      );
      expect(report.errors).toContainEqual(
        expect.objectContaining({ field: OKF_PROFILE_KEYS.subjectRefs })
      );
    }
  );

  it('retains a canonical conflict subject separately from supporting source evidence', () => {
    const content = factPage('Observation', {
      [OKF_PROFILE_KEYS.conflictStatus]: 'unresolved',
      [OKF_PROFILE_KEYS.subjectRefs]: [subjectUri],
    });
    expect(validateFact(content)).toMatchObject({ conformance: 'scope-schema-valid', errors: [] });
    const parsed = parseOkfDocument({ path: 'facts/release.md', content });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error('The canonical fixture must parse.');
    expect(parsed.document.frontmatter[OKF_PROFILE_KEYS.subjectRefs]).toEqual([subjectUri]);
    expect(parsed.document.frontmatter.sources).toEqual([]);
  });

  it('refuses a plain string in place of an owner-qualified subject URI', () => {
    const report = validateFact(
      factPage('Observation', {
        [OKF_PROFILE_KEYS.conflictStatus]: 'unresolved',
        [OKF_PROFILE_KEYS.subjectRefs]: ['not-an-owner-reference'],
      })
    );
    expect(report.errors).toContainEqual(
      expect.objectContaining({ field: OKF_PROFILE_KEYS.subjectRefs })
    );
  });
});

function registerOkfScopedProfileTests() {
  const features = ['openkit.knowledge-owner-scope.v1', 'openkit.knowledge-git-notebook.v1'];
  const ws = KnowledgeOwnerScopeSchema.options[1].parse({
    kind: 'workspace',
    workspaceId: allocateEntityId('ws'),
  });
  const user = KnowledgeOwnerScopeSchema.options[0].parse({
    kind: 'user',
    userId: allocateEntityId('usr'),
  });

  function page(fields: Record<string, unknown> = {}) {
    const frontmatter = {
      type: 'KnowledgePage',
      title: 'Scoped understanding',
      status: 'stable',
      sources: [],
      generated: { by: 'agent:knowledge-manager', at: '2026-10-16T00:00:00Z' },
      [OKF_PROFILE_KEYS.schemaVersion]: DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION,
      [OKF_PROFILE_KEYS.scope]: ws,
      [OKF_PROFILE_KEYS.requiredFeatures]: features,
      [OKF_PROFILE_KEYS.reviewState]: 'delegated',
      [OKF_PROFILE_KEYS.sensitivity]: 'normal',
      [OKF_PROFILE_KEYS.freshness]: 'unknown',
      ...fields,
    };
    return [
      '---',
      ...Object.entries(frontmatter)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => `${key}: ${JSON.stringify(value)}`),
      '---',
      'Exact body.\n',
    ].join('\n');
  }

  function parsedPage(fields: Record<string, unknown> = {}) {
    const parsed = parseOkfDocument({ path: 'pages/scoped.md', content: page(fields) });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error('Fixture must be valid generic OKF.');
    return parsed.document;
  }

  describe('OpenKit scoped profile v2', () => {
    it('names the accepted v2 profile and default scope schema versions', () => {
      expect(OPENKIT_KNOWLEDGE_PROFILE_VERSION).toBe('openkit-knowledge-profile-v2');
      expect(DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION).toBe('openkit-scope-knowledge-schema-v2');
    });

    it.each([user, ws, { kind: 'server' }])('accepts complete owner (case %#)', (scope) => {
      expect(
        validateOpenKitKnowledgeProfile(parsedPage({ [OKF_PROFILE_KEYS.scope]: scope }))
      ).toMatchObject({
        conformance: 'OpenKit-profile-valid',
        errors: [],
      });
    });

    it.each(
      [
        'workspace',
        null,
        [],
        { kind: 'other' },
        { kind: 'user' },
        { kind: 'user', userId: '' },
        { kind: 'user', userId: 1 },
        { kind: 'workspace' },
        { kind: 'workspace', workspaceId: '' },
        { kind: 'workspace', workspaceId: 1 },
        { kind: 'server', userId: user.userId },
        { ...ws, userId: user.userId },
      ].map((value) => [value])
    )('rejects an incomplete or contradictory owner (case %#)', (scope) => {
      expect(
        validateOpenKitKnowledgeProfile(parsedPage({ [OKF_PROFILE_KEYS.scope]: scope })).errors
      ).toContainEqual(
        expect.objectContaining({ code: 'profile.invalid_scope', field: OKF_PROFILE_KEYS.scope })
      );
    });

    it.each([undefined, null, 'openkit.knowledge-owner-scope.v1', [1]].map((value) => [value]))(
      'rejects missing or malformed required features %j',
      (requiredFeatures) => {
        expect(
          validateOpenKitKnowledgeProfile(
            parsedPage({ [OKF_PROFILE_KEYS.requiredFeatures]: requiredFeatures })
          ).errors
        ).toContainEqual(expect.objectContaining({ field: OKF_PROFILE_KEYS.requiredFeatures }));
      }
    );

    it.each([[], [features[0]], [features[1]]].map((value) => [value]))(
      'rejects an omitted required feature %j',
      (requiredFeatures) => {
        expect(
          validateOpenKitKnowledgeProfile(
            parsedPage({ [OKF_PROFILE_KEYS.requiredFeatures]: requiredFeatures })
          ).errors
        ).toContainEqual(
          expect.objectContaining({
            code: 'profile.missing_required_feature',
            field: OKF_PROFILE_KEYS.requiredFeatures,
          })
        );
      }
    );

    it('Case 20: refuses unknown x-openkit-required-features without rejecting the external OKF envelope', () => {
      const document = parsedPage({
        [OKF_PROFILE_KEYS.requiredFeatures]: [...features, 'openkit.future.v1'],
      });
      expect(validateOpenKitKnowledgeProfile(document)).toMatchObject({
        conformance: 'OKF-compatible',
        errors: [expect.objectContaining({ code: 'profile.unsupported_required_feature' })],
      });
    });

    it.each([
      { openkit_status: 'active' },
      { source_refs: [] },
      { schema_version: 'openkit-scope-knowledge-schema-v1' },
      { requiredFeatures: ['openkit.future.v1'] },
      { owner_scope: ws },
      { openkit_revision: 1 },
      { 'x-openkit-created-at': '2026-10-16T00:00:00Z' },
    ])('refuses obsolete v1 authority/profile keys (case %#)', (fields) => {
      expect(validateOpenKitKnowledgeProfile(parsedPage(fields)).errors).toContainEqual(
        expect.objectContaining({ code: 'profile.obsolete_authority_field' })
      );
    });

    it('validates delegated pages under the default v2 scope schema', () => {
      const document = parsedPage();
      expect(validateScopeKnowledgeSchema(document, undefined, ws)).toMatchObject({
        conformance: 'scope-schema-valid',
        scopeSchemaVersion: DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION,
        errors: [],
      });
    });

    it.each([
      [ws, user],
      [ws, { kind: 'server' }],
      [user, { ...user, userId: allocateEntityId('usr') }],
      [ws, { ...ws, workspaceId: allocateEntityId('ws') }],
      [{ kind: 'server' }, user],
    ])(
      'refuses a valid page owned by another admitted notebook (case %#)',
      (scope, expectedOwnerScope) => {
        const document = parsedPage({ [OKF_PROFILE_KEYS.scope]: scope });
        const expected = KnowledgeOwnerScopeSchema.parse(expectedOwnerScope);
        expect(validateScopeKnowledgeSchema(document, undefined, expected)).toMatchObject({
          conformance: 'OKF-compatible',
          errors: [
            expect.objectContaining({
              code: 'profile.scope_mismatch',
              field: OKF_PROFILE_KEYS.scope,
            }),
          ],
        });
      }
    );

    it('compares normalized owner values independent of YAML key order', () => {
      expect(
        validateKnowledgePageCandidate({
          path: 'pages/scoped.md',
          content: page({
            [OKF_PROFILE_KEYS.scope]: { workspaceId: ws.workspaceId, kind: 'workspace' },
          }),
          scopeSchemaText: DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT,
          expectedOwnerScope: ws,
          registeredSources: new Map(),
          knowledgeIds: new Set(),
        })
      ).toMatchObject({ conformance: 'scope-schema-valid', errors: [] });
    });

    it('refuses v1 and unknown schema/profile versions without fallback', () => {
      const v1Schema = parseScopeKnowledgeSchema(
        DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_TEXT.replaceAll(
          DEFAULT_SCOPE_KNOWLEDGE_SCHEMA_VERSION,
          'openkit-scope-knowledge-schema-v1'
        )
      );
      expect(v1Schema.ok).toBe(false);
      expect(v1Schema.errors).toContainEqual(
        expect.objectContaining({ code: 'scope_schema.version_mismatch', field: 'schema_version' })
      );
      expect(
        validateScopeKnowledgeSchema(
          parsedPage({ [OKF_PROFILE_KEYS.schemaVersion]: 'openkit-scope-knowledge-schema-v1' })
        )
      ).toMatchObject({
        conformance: 'OpenKit-profile-valid',
        errors: [
          expect.objectContaining({
            code: 'scope_schema.version_mismatch',
            field: OKF_PROFILE_KEYS.schemaVersion,
          }),
        ],
      });
    });

    it.each(
      [[1], [null], [{ reference: 'https://example.test' }], 'https://example.test'].map(
        (value) => [value]
      )
    )('keeps sources strict %j', (sources) => {
      expect(validateOpenKitKnowledgeProfile(parsedPage({ sources })).errors).toContainEqual(
        expect.objectContaining({ code: 'profile.invalid_sources' })
      );
    });
  });
}
registerOkfScopedProfileTests();
