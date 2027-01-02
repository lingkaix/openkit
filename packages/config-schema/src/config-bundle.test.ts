import { describe, expect, it } from 'vitest';
import {
  ConfigBundleManifestV1Schema,
  UnboundCredentialPlaceholderSchema,
} from './config-bundle.js';

describe('ConfigBundleManifestV1Schema', () => {
  it('accepts a valid single-scope manifest with unique paths and keys', () => {
    const manifest = ConfigBundleManifestV1Schema.parse({
      schemaVersion: 1,
      requiredFeatures: [],
      scopeKind: 'server',
      documents: [
        {
          kind: 'gateway',
          instanceId: 'default',
          path: 'documents/gateway.json',
          documentVersion: 1,
          byteLength: 120,
          digest: `sha256:${'a'.repeat(64)}`,
        },
        {
          kind: 'provider',
          instanceId: 'openai',
          path: 'documents/providers/openai.json',
          documentVersion: 2,
          byteLength: 88,
          digest: `sha256:${'b'.repeat(64)}`,
        },
      ],
      content: [
        {
          path: 'content/skills/demo/SKILL.md',
          byteLength: 42,
          digest: `sha256:${'c'.repeat(64)}`,
        },
      ],
    });
    expect(manifest.documents).toHaveLength(2);
    expect(
      UnboundCredentialPlaceholderSchema.parse({ unboundCredential: 'openai:primary' })
    ).toEqual({
      unboundCredential: 'openai:primary',
    });
  });

  it('rejects duplicate paths, duplicate keys, traversal paths, and backup/export manifests', () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    expect(() =>
      ConfigBundleManifestV1Schema.parse({
        schemaVersion: 1,
        scopeKind: 'server',
        documents: [
          {
            kind: 'gateway',
            instanceId: 'default',
            path: '../escape.json',
            documentVersion: 1,
            byteLength: 10,
            digest,
          },
        ],
      })
    ).toThrow();

    expect(() =>
      ConfigBundleManifestV1Schema.parse({
        schemaVersion: 1,
        scopeKind: 'server',
        documents: [
          {
            kind: 'gateway',
            instanceId: 'default',
            path: 'a.json',
            documentVersion: 1,
            byteLength: 10,
            digest,
          },
          {
            kind: 'gateway',
            instanceId: 'default',
            path: 'b.json',
            documentVersion: 1,
            byteLength: 10,
            digest,
          },
        ],
      })
    ).toThrow(/Duplicate bundle configuration key/i);

    const member = { path: 'a.json', byteLength: 10, digest };
    const gateway = { ...member, kind: 'gateway', instanceId: 'default', documentVersion: 1 };
    const provider = { ...gateway, kind: 'provider', instanceId: 'openai' };
    const bundle = (documents: object[], content: object[] = []) =>
      ConfigBundleManifestV1Schema.safeParse({
        schemaVersion: 1,
        scopeKind: 'server',
        documents,
        content,
      });
    const other = { path: 'b.json' };
    expect(bundle([gateway, { ...provider, ...other }], [{ ...member, path: 'c' }]).success).toBe(
      true
    );
    for (const [refused, path] of [
      [bundle([gateway, provider]), ['documents', 1, 'path']],
      [bundle([gateway], [member]), ['content', 0, 'path']],
      [
        bundle(
          [gateway],
          [
            { ...member, ...other },
            { ...member, ...other },
          ]
        ),
        ['content', 1, 'path'],
      ],
    ] as const) {
      expect(refused.error?.issues).toEqual([
        expect.objectContaining({
          message: expect.stringMatching(/Duplicate bundle member path/),
          path,
        }),
      ]);
    }

    expect(() =>
      ConfigBundleManifestV1Schema.parse({
        schemaVersion: 1,
        scopeKind: 'server',
        backupFormatVersion: 1,
        documents: [
          {
            kind: 'gateway',
            instanceId: 'default',
            path: 'a.json',
            documentVersion: 1,
            byteLength: 10,
            digest,
          },
        ],
      })
    ).toThrow();
  });
});
