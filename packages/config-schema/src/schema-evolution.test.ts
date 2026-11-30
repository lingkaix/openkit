import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  assertRegisteredRequiredFeatures,
  listRequiredFeatureDefinitions,
  parseRecordEnvelope,
  rewriteRecordEnvelope,
} from './schema-evolution.js';

/**
 * Creates one valid envelope fixture for schema-evolution tests.
 *
 * @returns Record envelope fixture with one unknown optional field.
 */
function envelopeFixture(): unknown {
  return {
    schemaVersion: 1,
    recordType: 'workspace',
    id: 'ws_00000000-0000-7000-8000-000000000001',
    ownerScope: 'workspace',
    lineage: {
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      requestId: 'req_demo',
    },
    createdAt: '2026-07-04T00:00:00.000Z',
    updatedAt: '2026-07-04T00:00:00.000Z',
    contentDigest: 'sha256:demo',
    redactionLevel: 'product',
    sensitivity: 'internal',
    requiredFeatures: [],
    extensions: {
      storage: { note: 'optional' },
    },
    futureOptionalField: 'preserve me',
  };
}

describe('schema evolution record envelope', () => {
  it('accepts unknown optional fields while validating known envelope fields', () => {
    const parsed = parseRecordEnvelope(envelopeFixture());

    expect(parsed.futureOptionalField).toBe('preserve me');
    expect(parsed.lineage.workspaceId).toBe('ws_00000000-0000-7000-8000-000000000001');
  });

  it('fails closed for unsupported required features', () => {
    expect(() =>
      parseRecordEnvelope(
        {
          ...envelopeFixture(),
          requiredFeatures: ['workspace.mount.fuse'],
        },
        { supportedFeatures: [] }
      )
    ).toThrow('Unsupported required feature: workspace.mount.fuse');
    expect(() =>
      parseRecordEnvelope({
        ...envelopeFixture(),
        requiredFeatures: ['workspace.mount.fuse'],
      })
    ).toThrow('Unsupported required feature: workspace.mount.fuse');
  });

  it('rejects an unsupported major version before decoding the envelope payload', () => {
    let payloadRead = false;
    const candidate = { ...(envelopeFixture() as object), schemaVersion: 2 };
    Object.defineProperty(candidate, 'contentDigest', {
      enumerable: true,
      get: () => {
        payloadRead = true;
        return 'sha256:unread-payload';
      },
    });
    expect(() => parseRecordEnvelope(candidate)).toThrow();
    expect(payloadRead).toBe(false);
  });

  it('refuses an unmet minimum Core version rather than treating it as descriptive data', () => {
    expect(() =>
      parseRecordEnvelope({ ...(envelopeFixture() as object), minCoreVersion: '999.0.0' })
    ).toThrow();
  });

  it('rejects an unsupported organization owner scope in the common parser and rewriter', () => {
    const candidate = { ...(envelopeFixture() as object), ownerScope: 'organization' };

    expect(() => parseRecordEnvelope(candidate)).toThrow('Invalid option: expected one of');
    expect(() =>
      rewriteRecordEnvelope(candidate, { updatedAt: '2026-07-04T01:00:00.000Z' })
    ).toThrow('Invalid option: expected one of');
  });

  it('rejects writer-required features that are not in the registry', () => {
    expect(() => assertRegisteredRequiredFeatures(['workspace.mount.telepathy'])).toThrow(
      'Unregistered required feature: workspace.mount.telepathy'
    );
  });

  it('registers the immutable Thread entry-path record feature', () => {
    expect(() => assertRegisteredRequiredFeatures(['openkit.thread-entry.v1'])).not.toThrow();
  });

  it('registers work observations but requires explicit reader support', () => {
    const feature = 'openkit.work-observations.v1';
    expect(() => assertRegisteredRequiredFeatures([feature])).not.toThrow();
    const envelope = { ...envelopeFixture(), requiredFeatures: [feature] };
    expect(() => parseRecordEnvelope(envelope)).toThrow(`Unsupported required feature: ${feature}`);
    expect(
      parseRecordEnvelope(envelope, { supportedFeatures: [feature] }).requiredFeatures
    ).toEqual([feature]);
  });

  it('registers inert recurring history and requires explicit reader support', () => {
    const feature = 'workspace.recurring-triggers.v1';
    expect(() => assertRegisteredRequiredFeatures([feature])).not.toThrow();
    const envelope = { ...envelopeFixture(), requiredFeatures: [feature] };
    expect(() => parseRecordEnvelope(envelope)).toThrow(`Unsupported required feature: ${feature}`);
    expect(
      parseRecordEnvelope(envelope, { supportedFeatures: [feature] }).requiredFeatures
    ).toEqual([feature]);
  });

  it('registers recurring closure history and requires explicit reader support', () => {
    const feature = 'workspace.recurring-history.v1';
    expect(() => assertRegisteredRequiredFeatures([feature])).not.toThrow();
    const envelope = { ...envelopeFixture(), requiredFeatures: [feature] };
    expect(() => parseRecordEnvelope(envelope)).toThrow(`Unsupported required feature: ${feature}`);
    expect(
      parseRecordEnvelope(envelope, { supportedFeatures: [feature] }).requiredFeatures
    ).toEqual([feature]);
  });

  it('refuses the pre-release unnamespaced recurring closure feature', () => {
    expect(() => assertRegisteredRequiredFeatures(['recurring-history-v1'])).toThrow(
      'Unregistered required feature: recurring-history-v1'
    );
    expect(() =>
      parseRecordEnvelope(
        { ...envelopeFixture(), requiredFeatures: ['recurring-history-v1'] },
        { supportedFeatures: ['workspace.recurring-history.v1'] }
      )
    ).toThrow('Unregistered required feature: recurring-history-v1');
  });

  it.each(['runtime.evidence.v1', 'worker.runtime-provenance.v1', 'evidence.bundle.v1'])(
    'registers the evidence writer feature %s and requires explicit reader support',
    (feature) => {
      expect(() => assertRegisteredRequiredFeatures([feature])).not.toThrow();
      const envelope = { ...envelopeFixture(), requiredFeatures: [feature] };
      expect(() => parseRecordEnvelope(envelope)).toThrow(
        `Unsupported required feature: ${feature}`
      );
      expect(
        parseRecordEnvelope(envelope, { supportedFeatures: [feature] }).requiredFeatures
      ).toEqual([feature]);
    }
  );

  it('keeps the required-feature registry aligned with the accepted spec table', () => {
    const spec = readFileSync(
      new URL('../../../docs/specs/20260703-schema_evolution_record_envelope.md', import.meta.url),
      'utf8'
    );
    const table = spec.slice(spec.indexOf('| Feature |'), spec.indexOf('## Extension Namespaces'));
    const specFeatures = [...table.matchAll(/^\| `([^`]+)` \| (active|withdrawn) \| (.+) \|$/gm)]
      .map((match) => ({
        id: match[1],
        status: match[2],
        description: match[3],
      }))
      .sort((left, right) => left.id.localeCompare(right.id));

    expect(specFeatures).toEqual(listRequiredFeatureDefinitions());
  });

  it('preserves unknown optional fields during same-record rewrites', () => {
    const rewritten = rewriteRecordEnvelope(envelopeFixture(), {
      updatedAt: '2026-07-04T01:00:00.000Z',
      extensions: {
        storage: { note: 'updated' },
      },
    });

    expect(rewritten).toMatchObject({
      id: 'ws_00000000-0000-7000-8000-000000000001',
      updatedAt: '2026-07-04T01:00:00.000Z',
      futureOptionalField: 'preserve me',
      extensions: {
        storage: { note: 'updated' },
      },
    });
  });
});
