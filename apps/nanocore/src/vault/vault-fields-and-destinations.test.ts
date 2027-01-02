import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  injectionPathSupportsItemDestinations,
  isDestinationAllowedByItem,
  isDestinationListNarrowingOrEqual,
  isHelperHostAllowedByItem,
  normalizeDestination,
  normalizeExactOrigin,
  normalizeItemDestinations,
  originOfEndpoint,
} from './destination.js';
import {
  isProgramPlaceEndedByRestart,
  parseProcInitStartTime,
  readCurrentProgramPlace,
  setProgramPlaceForTest,
} from './program-place.js';
import {
  isKnownVaultFieldType,
  MAX_VAULT_FIELDS_TOTAL_CHARS,
  openMaterial,
  openMaterialField,
  openMaterialFields,
  parseVaultFieldsDeclarationJson,
  resolveVaultFieldDeclaration,
  sealMaterial,
  sealMaterialFields,
  validateAuthoredVaultFieldDeclarations,
} from './vault-material.js';

const MASTER_KEY = randomBytes(32);
const ITEM = {
  ownerScope: 'workspace' as const,
  workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  referenceId: 'vault_00000000-0000-7000-8000-000000000001',
  version: 1,
};

afterEach(() => {
  setProgramPlaceForTest(null);
});

describe('Vault multi-field material codec (A-VLT-32)', () => {
  it('seals and opens multiple fields, returns file and non-UTF-8 bytes unchanged, and enforces field agreement', () => {
    const declarations = validateAuthoredVaultFieldDeclarations([
      { id: 'username', type: 'text' },
      { id: 'password', type: 'concealed' },
      { id: 'cert', type: 'file' },
      { id: 'raw', type: 'private-key' },
    ]);
    const binaryCert = Buffer.from([0x00, 0xff, 0x80, 0x7f, 0x41]);
    const nonUtf8Key = Buffer.from([0xfe, 0xff, 0x01, 0x02]);
    const sealed = sealMaterialFields(MASTER_KEY, ITEM, declarations, [
      { id: 'username', value: 'alice' },
      { id: 'password', value: 'p@ss"word\n雪' },
      { id: 'cert', value: binaryCert },
      { id: 'raw', value: nonUtf8Key },
    ]);

    const opened = openMaterialFields(MASTER_KEY, ITEM, declarations, sealed);
    expect(opened.get('username')?.toString('utf8')).toBe('alice');
    expect(opened.get('password')?.toString('utf8')).toBe('p@ss"word\n雪');
    expect(opened.get('cert')?.equals(binaryCert)).toBe(true);
    expect(opened.get('raw')?.equals(nonUtf8Key)).toBe(true);

    // Omitting fieldId on a multi-field item is refused; naming one field returns only that field.
    expect(() => openMaterialField(MASTER_KEY, ITEM, declarations, sealed, null)).toThrow(
      /explicit field/i
    );
    expect(
      openMaterialField(MASTER_KEY, ITEM, declarations, sealed, 'password').toString('utf8')
    ).toBe('p@ss"word\n雪');

    // Mismatched field declarations fail closed.
    expect(() =>
      openMaterialFields(MASTER_KEY, ITEM, [{ id: 'username', type: 'text' }], sealed)
    ).toThrow(/disagrees/i);
  });

  it('enforces the 65,536-character input limit on new entries while keeping larger migrated values readable', () => {
    const declarations = [{ id: 'value', type: 'concealed' }] as const;
    const exactLimit = 'a'.repeat(MAX_VAULT_FIELDS_TOTAL_CHARS);
    expect(() =>
      sealMaterialFields(MASTER_KEY, ITEM, declarations, [{ id: 'value', value: exactLimit }])
    ).not.toThrow();
    expect(() =>
      sealMaterialFields(MASTER_KEY, ITEM, declarations, [{ id: 'value', value: `${exactLimit}x` }])
    ).toThrow(/65536/);

    // Legacy move / single-field compatibility keeps values larger than the input limit usable byte for byte.
    const oversized = Buffer.alloc(MAX_VAULT_FIELDS_TOTAL_CHARS + 512, 0xab);
    const sealedLegacy = sealMaterial(MASTER_KEY, ITEM, oversized);
    expect(openMaterial(MASTER_KEY, ITEM, sealedLegacy).equals(oversized)).toBe(true);
  });

  it('preserves unknown field types on read and refuses delivering them', () => {
    const parsed = parseVaultFieldsDeclarationJson(
      JSON.stringify([{ id: 'token', type: 'future-passkey' }])
    );
    expect(parsed).toEqual([{ id: 'token', type: 'future-passkey' }]);
    expect(isKnownVaultFieldType('future-passkey')).toBe(false);
    expect(() => validateAuthoredVaultFieldDeclarations(parsed)).toThrow(/Unsupported Vault field/);

    const sealed = sealMaterialFields(MASTER_KEY, ITEM, parsed, [{ id: 'token', value: 'v1' }]);
    expect(openMaterialFields(MASTER_KEY, ITEM, parsed, sealed).get('token')?.toString()).toBe(
      'v1'
    );
    expect(() => openMaterialField(MASTER_KEY, ITEM, parsed, sealed, 'token')).toThrow(
      /cannot be delivered/i
    );
    expect(resolveVaultFieldDeclaration(parsed, null)).toEqual({
      id: 'token',
      type: 'future-passkey',
    });
  });
});

describe('Vault destination normalization and enforcement (A-VLT-33)', () => {
  it('normalizes exact origins and connection host:port destinations and rejects paths or credentials', () => {
    expect(normalizeExactOrigin('HTTPS://API.GitHub.com:443')).toBe('https://api.github.com');
    expect(normalizeExactOrigin('https://api.example.com:8443')).toBe(
      'https://api.example.com:8443'
    );
    expect(originOfEndpoint('https://api.example.com:8443/mcp/v1?x=1')).toBe(
      'https://api.example.com:8443'
    );
    expect(normalizeDestination('SMTP.Example.Org:465')).toBe('smtp.example.org:465');

    for (const bad of [
      'https://api.example.com/',
      'https://api.example.com/mcp',
      `https://${'alice'}@${'api.example.com'}`,
      `https://${'alice'}:${'example'}@${'api.example.com'}`,
      'ftp://files.example.com',
      'api.example.com',
      'smtp.example.org:0',
      'smtp.example.org:99999',
    ]) {
      expect(() => normalizeExactOrigin(bad), bad).toThrow();
    }
    for (const bad of ['api.example.com', 'smtp.example.org:0', 'smtp.example.org:99999']) {
      expect(() => normalizeDestination(bad), bad).toThrow();
    }
  });

  it('distinguishes null (not stated) from [] (nowhere) and checks narrowing vs widening', () => {
    expect(isDestinationAllowedByItem(null, 'https://any.example.com')).toBe(true);
    expect(isDestinationAllowedByItem([], 'https://any.example.com')).toBe(false);
    expect(
      isDestinationAllowedByItem(['https://api.github.com'], 'https://api.github.com:443')
    ).toBe(true);
    expect(isDestinationAllowedByItem(['https://api.github.com'], 'https://evil.example.com')).toBe(
      false
    );

    const normalized = normalizeItemDestinations([
      'HTTPS://API.GITHUB.COM:443',
      'https://api.github.com',
      'SMTP.Example.Org:465',
    ]);
    expect(normalized).toEqual(['https://api.github.com', 'smtp.example.org:465']);

    expect(isDestinationListNarrowingOrEqual(null, ['https://api.github.com'])).toBe(true);
    expect(isDestinationListNarrowingOrEqual(null, [])).toBe(true);
    expect(isDestinationListNarrowingOrEqual(['https://api.github.com'], [])).toBe(true);
    expect(isDestinationListNarrowingOrEqual(['https://api.github.com'], null)).toBe(false);
    expect(
      isDestinationListNarrowingOrEqual(
        ['https://api.github.com'],
        ['https://api.github.com', 'https://other.example.com']
      )
    ).toBe(false);
  });

  it('checks Git-HTTPS / Docker helper hosts and refuses unchecked paths for destination-restricted items', () => {
    expect(isHelperHostAllowedByItem(null, 'github.com')).toBe(true);
    expect(isHelperHostAllowedByItem([], 'github.com')).toBe(false);
    expect(isHelperHostAllowedByItem(['https://github.com'], 'github.com')).toBe(true);
    expect(
      isHelperHostAllowedByItem(['https://registry.example.com:5000'], 'registry.example.com:5000')
    ).toBe(true);
    expect(isHelperHostAllowedByItem(['https://github.com'], 'evil.example.com')).toBe(false);
    expect(isHelperHostAllowedByItem(['http://github.com'], 'github.com')).toBe(false);

    for (const checked of [
      'gateway-only',
      'core-connection',
      'backend-provider',
      'git-https',
      'docker',
    ]) {
      expect(injectionPathSupportsItemDestinations(checked), checked).toBe(true);
    }
    for (const unchecked of [
      'runtime-file',
      'runtime-env',
      'runtime-token',
      'ssh-agent',
      'kubernetes',
      'google',
    ]) {
      expect(injectionPathSupportsItemDestinations(unchecked), unchecked).toBe(false);
    }
  });
});

describe('Core program holder place (A-VLT-10)', () => {
  it('reads Linux /proc place facts, parses tricky /proc/1/stat comm names, and never auto-closes restored records', () => {
    expect(
      parseProcInitStartTime(
        '1 (init (wrapper)) S 0 1 1 0 -1 4194560 10 0 0 0 0 0 0 0 20 0 1 0 987654 12345 100'
      )
    ).toBe('987654');

    const real = readCurrentProgramPlace();
    expect(real.kind).toBe('program');
    expect(real.bootId.length).toBeGreaterThan(0);
    expect(real.pidNamespace).toMatch(/^pid:\[\d+\]$/);
    expect(real.initStartTime).toMatch(/^\d+$/);

    const same = { ...real };
    const newContainer = { ...real, pidNamespace: 'pid:[9999999999]' };
    const restored = { ...newContainer, restoreId: 'rst_00000000-0000-7000-8000-000000000001' };
    expect(isProgramPlaceEndedByRestart(same, real)).toBe(false);
    expect(isProgramPlaceEndedByRestart(newContainer, real)).toBe(true);
    expect(isProgramPlaceEndedByRestart(restored, real)).toBe(false);
  });
});
