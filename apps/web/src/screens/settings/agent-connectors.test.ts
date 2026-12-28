import { parse } from 'jsonc-parser';
import { describe, expect, it } from 'vitest';
import {
  AGENT_CONNECTORS_FEATURE,
  applyConfirmedAgentConnectors,
  editAgentConnectorsInDraft,
  parseAgentConnectorSelection,
} from './agent-connectors';

const BASE_PI_TEMPLATE = `{
  // Keep operator comment on top.
  "schemaVersion": 1,
  "id": "agent_pi",
  "displayName": "Pi",
  "models": {
    "preferredLogicalModelId": "core",
    "allowedLogicalModelIds": ["core"]
  },
  "runtime": {
    "kind": "pi",
    "adapter": "pi",
    "image": { "kind": "reference", "ref": "openkit/worker-pi:dev", "pullPolicy": "if-not-present" },
    "binaries": [{ "id": "pi", "path": "/usr/local/bin/pi" }]
  }
}
`;

function injectRootFields(template: string, fields: string): string {
  return template.replace(/\n\}\s*$/, `,\n  ${fields}\n}\n`);
}

describe('agent-connectors structured JSONC editing', () => {
  it.each([
    ['plain duplicate connectors', '"connectors": ["alpha"],\n  "connectors": ["beta"]'],
    ['escaped duplicate connectors', '"connectors": ["alpha"],\n  "connec\\u0074ors": ["beta"]'],
    [
      'plain duplicate requiredFeatures',
      '"connectors": ["alpha"],\n  "requiredFeatures": [],\n  "requiredFeatures": ["openkit.agent-connectors.v1"]',
    ],
    [
      'escaped duplicate requiredFeatures',
      '"connectors": ["alpha"],\n  "requiredFeatures": [],\n  "required\\u0046eatures": ["openkit.agent-connectors.v1"]',
    ],
  ])(
    'refuses %s before editing so confirming none or replacing never activates an untouched list',
    (_label, fields) => {
      const source = injectRootFields(BASE_PI_TEMPLATE, fields);
      const parsed = parseAgentConnectorSelection(source);

      expect(parsed.parseable).toBe(true);
      expect(editAgentConnectorsInDraft(source, [])).toBeNull();
      expect(applyConfirmedAgentConnectors(source, [])).toBeNull();
      expect(applyConfirmedAgentConnectors(source, ['gamma'])).toBeNull();
      expect(
        (parsed as { duplicateKeys?: readonly string[] }).duplicateKeys?.length ?? 0
      ).toBeGreaterThan(0);
    }
  );

  it.each([
    ['empty selection over unmarked list', '"connectors": ["beta"]', []],
    ['nonempty replacement over unmarked list', '"connectors": ["beta"]', ['alpha', 'gamma']],
    ['empty selection over escaped single connectors key', '"connec\\u0074ors": ["beta"]', []],
    [
      'nonempty selection over confirmed list',
      '"connectors": ["alpha"],\n  "requiredFeatures": ["openkit.agent-connectors.v1", "other.feature.v1"]',
      ['gamma'],
    ],
  ])(
    'round-trips %s exactly while preserving unrelated comments and features',
    (_label, fields, selected) => {
      const source = injectRootFields(BASE_PI_TEMPLATE, fields);
      const updated = applyConfirmedAgentConnectors(source, selected);
      expect(updated).not.toBeNull();
      expect(updated).toContain('// Keep operator comment on top.');

      const errors: unknown[] = [];
      const decoded = parse(updated!, errors as never, { allowTrailingComma: true }) as {
        connectors: string[];
        requiredFeatures: string[];
      };
      expect(errors).toEqual([]);
      expect(decoded.connectors).toEqual(selected);
      expect(decoded.requiredFeatures).toContain(AGENT_CONNECTORS_FEATURE);

      const reparsed = parseAgentConnectorSelection(updated!);
      expect(reparsed.parseable).toBe(true);
      expect(reparsed.confirmed).toBe(true);
      expect(reparsed.unmarked).toBe(false);
      expect(reparsed.connectors).toEqual(selected);
    }
  );

  it('edits connectors directly in the draft while clearing confirmation until explicitly confirmed', () => {
    const confirmed = applyConfirmedAgentConnectors(
      injectRootFields(
        BASE_PI_TEMPLATE,
        '"connectors": ["alpha"],\n  "requiredFeatures": ["openkit.agent-connectors.v1", "other.feature.v1"]'
      ),
      ['alpha']
    );
    expect(confirmed).not.toBeNull();

    const edited = editAgentConnectorsInDraft(confirmed!, []);
    expect(edited).not.toBeNull();
    expect(edited).toContain('// Keep operator comment on top.');

    const reparsed = parseAgentConnectorSelection(edited!);
    expect(reparsed.parseable).toBe(true);
    expect(reparsed.confirmed).toBe(false);
    expect(reparsed.connectors).toEqual([]);
    expect(reparsed.requiredFeatures).toEqual(['other.feature.v1']);
  });
});
