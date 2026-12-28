import { describe, expect, it } from 'vitest';
import { parseWorkspaceMcpServerCatalog, WorkspaceMcpServerCatalogSchema } from './index.js';

describe('A-SUP-22: only HTTP servers enter a managed MCP catalog', () => {
  for (const [name, read] of [
    ['strict', (value: unknown) => WorkspaceMcpServerCatalogSchema.parse(value)],
    ['retained', parseWorkspaceMcpServerCatalog],
  ] as const) {
    it.each([true, false])(
      `${name} reader checks a credential-free transport even with enabled=%s`,
      (enabled) => {
        const catalog = (transport: object) => ({
          schemaVersion: 1,
          servers: [
            {
              allowedTools: ['echo'],
              credentialBindings: [],
              enabled,
              id: 'echo',
              schemaPolicy: 'tracking',
              transport,
            },
          ],
        });
        const http = { kind: 'http', endpoint: 'https://mcp.example.test/mcp' };
        expect(read(catalog(http)).servers[0]).toMatchObject({ enabled, transport: http });
        expect(() => read(catalog({ kind: 'stdio', command: 'node' }))).toThrow();
      }
    );

    it(`${name} reader independently rejects an environment credential sink`, () => {
      const catalog = (sink: object) => ({
        schemaVersion: 1,
        servers: [
          {
            allowedTools: ['echo'],
            enabled: true,
            id: 'echo',
            schemaPolicy: 'tracking',
            transport: { kind: 'http', endpoint: 'https://mcp.example.test/mcp' },
            credentialBindings: [
              { slot: 'token', vaultGrantId: 'grant_00000000-0000-7a77-8a56-84fc4fb5c8ba', sink },
            ],
          },
        ],
      });
      const header = { kind: 'header', name: 'Authorization' };
      expect(read(catalog(header)).servers[0]?.credentialBindings[0]?.sink).toEqual(header);
      expect(() => read(catalog({ kind: 'env', name: 'ACCESS_TOKEN' }))).toThrow();
    });
  }
});
