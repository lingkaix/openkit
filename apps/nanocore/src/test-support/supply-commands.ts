import { RUNTIME_FILE_SUPPLY_BY_KIND, SUPPLY_OPERATION_IDS } from '../policy/default-policy.js';
import { PUBLISHED_OPERATIONS, publishedInput } from './operation-inputs.js';

/** Every supply command has a well-formed input. Use a stale revision or an absent target so no outside service is called. */
export function supplyCommands(workspaceId: string) {
  const ids = [...SUPPLY_OPERATION_IDS, ...RUNTIME_FILE_SUPPLY_BY_KIND];
  return ids.flatMap((id) => {
    const published = PUBLISHED_OPERATIONS.find((operation) => operation.id === id)!;
    const base = publishedInput(published, {
      workspaceId,
      expectedRevision: 100_000,
      ...(id === 'vault.provider-api-key-set'
        ? { providerId: 'openai', expectedSecretRef: null, apiKey: 'fixture' }
        : {}),
      ...(id === 'catalog.plugin-import'
        ? {
            tree: [
              {
                kind: 'file',
                path: 'plugin.json',
                contentBase64: Buffer.from(
                  JSON.stringify({
                    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
                    name: 'sample-plugin',
                    version: '1.0.0',
                    description: 'Sample plugin',
                  })
                ).toString('base64'),
              },
              {
                kind: 'file',
                path: 'skills/helper/SKILL.md',
                contentBase64: Buffer.from(
                  '---\nname: helper\ndescription: Plugin skill\n---\nSample.'
                ).toString('base64'),
              },
            ],
          }
        : {}),
      ...(id === 'catalog.skill-import'
        ? { tree: [{ kind: 'file', path: 'SKILL.md', contentBase64: 'IyBTa2lsbA==' }] }
        : {}),
    });
    if (id === 'administration.connector-stage') {
      const declaration = base.declaration as {
        actions?: Array<{ openapi?: { path?: string; response?: Record<string, unknown> } }>;
      };
      const firstAction = declaration.actions?.[0];
      if (firstAction?.openapi) {
        firstAction.openapi.path = '/items';
        firstAction.openapi.response = { successStatus: [200], emptyBody: true };
      }
    }
    if (id === 'administration.connector-select') {
      const connection = base.connection as Record<string, unknown>;
      connection.endpoint = 'https://example.invalid/api';
      connection.grants = {};
    }
    const bodies = id.startsWith('runtime.file-')
      ? (id === 'runtime.file-delete' ? ['provider'] : ['gateway', 'provider']).map((kind) => ({
          ...base,
          kind,
          id: kind === 'gateway' ? 'gateway.jsonc' : 'providers/sample.provider.jsonc',
          expectedRevision: 'stale',
        }))
      : [base];
    return bodies.map((input) => ({ id, input }));
  });
}
