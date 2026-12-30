import { describe, expect, it } from 'vitest';

import { parseStrictConfigJsonc } from './config-spine-contract.js';

describe('configuration JSONC', () => {
  it('parses comments and trailing commas into a plain object', () => {
    const parsed = parseStrictConfigJsonc(
      `{
        // NanoCore mode selected by the operator.
        "mode": "server",
        "defaults": {
          "workspaceId": "ws_00000000-0000-7000-8000-000000000001",
        },
      }`,
      undefined,
      'server.jsonc'
    );

    expect(parsed).toEqual({
      mode: 'server',
      defaults: {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      },
    });
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
  });

  it('rejects invalid JSONC with source context', () => {
    expect(() => parseStrictConfigJsonc('{ "mode": ', undefined, 'broken.server.jsonc')).toThrow(
      /Invalid JSONC in broken.server.jsonc/
    );
  });
});
