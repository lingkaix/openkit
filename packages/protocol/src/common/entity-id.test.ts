import { describe, expect, it, vi } from 'vitest';
import { assistantHandoffTaskThreadId } from '../models/item.js';
import {
  allocateEntityId,
  canonicalIdentifierName,
  deriveEntityId,
  ENTITY_KINDS,
  entityIdPattern,
  isEntityId,
} from './entity-id.js';

const turnId = 'tu_01890f3e-0000-7000-8000-000000000001';

describe('canonical entity identifiers', () => {
  it('keeps one compiled pattern for each kind', () => {
    for (const kind of ENTITY_KINDS) {
      expect(entityIdPattern(kind)).toBe(entityIdPattern(kind));
    }
    expect(() => entityIdPattern('not-a-kind' as (typeof ENTITY_KINDS)[number])).toThrow(
      'Unknown entity kind'
    );
    expect(() => entityIdPattern('constructor' as (typeof ENTITY_KINDS)[number])).toThrow(
      'Unknown entity kind'
    );
  });

  it('keeps the Thread ID of a confirmed Task, which stored Threads have', () => {
    expect(assistantHandoffTaskThreadId('0b9f3c1e-6a52-5f0e-9d43-1c7a2f8e4b60')).toBe(
      'th_b43484c5-9ac2-56eb-911a-38e7f9dcdd98'
    );
  });

  it.each(['host', 'hepoch', 'sbx', 'sbxi', 'wkr'] as const)(
    'admits independent UUIDv7 for runtime kind %s',
    (kind) => {
      const uuid = '01890f3e-0000-7000-8000-000000000001';
      expect(isEntityId(kind, `${kind}_${uuid}`)).toBe(true);
      expect(isEntityId(kind, allocateEntityId(kind))).toBe(true);
      expect(isEntityId(kind, `ws_${uuid}`)).toBe(false);
      expect(isEntityId(kind, `${kind}_01890f3e-0000-5000-8000-000000000001`)).toBe(false);
      expect(isEntityId(kind, `${kind}_01890f3e-0000-7000-c000-000000000001`)).toBe(false);
    }
  );

  it.each([
    'SBXI_01890f3e-0000-7000-8000-000000000001',
    'sbxi_01890F3E-0000-7000-8000-000000000001',
    'sbxi_01890f3e000070008000000000000001',
    'sbxi_01890f3e-0000-7000-8000-000000000001\n',
  ])('refuses noncanonical Sandbox incarnation ID %j', (id) => {
    expect(isEntityId('sbxi', id)).toBe(false);
  });

  it('allocates independent v7 ids with the admitted timestamp and variant for every kind', () => {
    for (const kind of ENTITY_KINDS) {
      const id = allocateEntityId(kind, new Date(0x01890f3e0000));
      expect(id).toMatch(
        new RegExp(`^${kind}_01890f3e-0000-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
      );
      expect(isEntityId(kind, id)).toBe(true);
      expect(isEntityId(kind === 'ws' ? 'th' : 'ws', id)).toBe(false);
    }
  });
  it('keeps independent identity unique in the same millisecond without claiming a total order', () => {
    const ids = Array.from({ length: 1024 }, () => allocateEntityId('ws', new Date(0)));
    expect(new Set(ids).size).toBe(ids.length);
    expect(allocateEntityId('ws', new Date(1)).startsWith('ws_00000000-0001-7')).toBe(true);
    expect(allocateEntityId('ws', new Date(0)).startsWith('ws_00000000-0000-7')).toBe(true);
    expect(allocateEntityId('ws', new Date(0xffffffffffff)).startsWith('ws_ffffffff-ffff-7')).toBe(
      true
    );
  });
  it.each([new Date(-1), new Date(Number.NaN), new Date(0x1000000000000)])(
    'refuses an invalid UUID timestamp %s',
    (date) => {
      expect(() => allocateEntityId('ws', date)).toThrow();
    }
  );
  it('propagates entropy failure rather than returning a weak or replacement identity', () => {
    const entropy = vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(() => {
      throw new Error('entropy unavailable');
    });
    try {
      expect(() => allocateEntityId('ws')).toThrow('entropy unavailable');
    } finally {
      entropy.mockRestore();
    }
  });
  it('derives the fixed UUIDv5 name without depending on a clock or process state', () => {
    // Reference fixed with Python stdlib uuid.uuid5 and the accepted it namespace, not this codec.
    expect(deriveEntityId('it', ['chat-user', turnId])).toBe(
      'it_2a5773ee-1d5e-51ee-8997-2a1b24dd6558'
    );
    expect(deriveEntityId('it', ['chat-user', turnId])).toBe(
      'it_2a5773ee-1d5e-51ee-8997-2a1b24dd6558'
    );
    expect(deriveEntityId('it', ['assistant-answer', turnId])).not.toBe(
      deriveEntityId('it', ['chat-user', turnId])
    );
    expect(deriveEntityId('it', [turnId, 'chat-user'])).not.toBe(
      deriveEntityId('it', ['chat-user', turnId])
    );
  });
  it('retains the declared recurring occurrence and fixed Turn names', () => {
    const pair = ['auto_01890f3e-0000-7000-8000-000000000001', '2026-10-16T00:00:00.000Z'];
    // Independent Python stdlib uuid.uuid5 vectors over the accepted namespaces and JSON names.
    expect(deriveEntityId('occ', pair)).toBe('occ_704590bf-947f-5c92-897f-41a8bc16fa85');
    expect(deriveEntityId('tu', ['recurring', ...pair])).toBe(
      'tu_1326df3f-cb8b-5364-af47-4c767958f239'
    );
  });
  it('retains the deletion-request recovery export identity with its complete immutable input', () => {
    const requestId = '0190f4c8-0000-4000-8000-000000000001';
    const id = deriveEntityId('wsexp', ['delete', requestId]);
    expect(id).toBe('wsexp_bff02f51-45bb-5e8f-9adb-4e4a3a55159a');
    expect(deriveEntityId('wsexp', ['delete', requestId])).toBe(id);
    expect(deriveEntityId('wsexp', ['delete', '0190f4c8-0000-4000-8000-000000000002'])).not.toBe(
      id
    );
    expect(isEntityId('wsexp', id)).toBe(true);
    expect(isEntityId('wsexp', `wsexp_delete_${requestId}`)).toBe(false);
  });
  it('derives deterministic ksup suppression identifiers distinct from ks Knowledge Sources', () => {
    const id = deriveEntityId('ksup', {
      scope: 'workspace',
      pageId: 'guide/intro',
      requestId: 'req-1',
    });
    expect(id.startsWith('ksup_')).toBe(true);
    expect(isEntityId('ksup', id)).toBe(true);
    expect(isEntityId('ks', id)).toBe(false);
    expect(
      deriveEntityId('ksup', { scope: 'workspace', pageId: 'guide/intro', requestId: 'req-1' })
    ).toBe(id);
    expect(
      deriveEntityId('ksup', { scope: 'workspace', pageId: 'guide/other', requestId: 'req-1' })
    ).not.toBe(id);
  });
  it('binds a stopped-server recovery Token to the exact retained attempt', () => {
    const requestId = '0190f4c8-0000-4000-8000-000000000001';
    const id = deriveEntityId('tok', ['admin_recovery', requestId]);
    expect(id).toBe('tok_9cd8c207-2268-556f-b473-c80470a61936');
    expect(deriveEntityId('tok', ['admin_recovery', requestId])).toBe(id);
    expect(
      deriveEntityId('tok', ['admin_recovery', '0190f4c8-0000-4000-8000-000000000002'])
    ).not.toBe(id);
    expect(isEntityId('tok', id)).toBe(true);
  });
  it('matches every accepted namespace using an independent UUIDv5 reference', () => {
    for (const [kind, expected] of Object.entries(NAMESPACE_VECTORS)) {
      expect(
        deriveEntityId(kind as Parameters<typeof deriveEntityId>[0], ['reference', '🌍'.repeat(40)])
      ).toBe(`${kind}_${expected}`);
    }
  });
  it('uses complete recursive JCS names, including numeric-looking object keys and native types', () => {
    expect(
      canonicalIdentifierName({
        z: { b: 2, a: 1 },
        a: [1, '1', null, true, -0],
        '2': 'two',
        '10': 'ten',
      })
    ).toBe('{"10":"ten","2":"two","a":[1,"1",null,true,0],"z":{"a":1,"b":2}}');
    expect(deriveEntityId('cap', ['mcp', 'snapshot', 'server', 'operation', 1])).not.toBe(
      deriveEntityId('cap', ['mcp', 'snapshot', 'server', 'operation', '1'])
    );
    expect(deriveEntityId('tu', { b: [2, { z: 1, a: 0 }], a: 1 })).toBe(
      deriveEntityId('tu', { a: 1, b: [2, { a: 0, z: 1 }] })
    );
    expect(deriveEntityId('it', [' x '])).not.toBe(deriveEntityId('it', ['x']));
    expect(deriveEntityId('it', ['é'])).not.toBe(deriveEntityId('it', ['e\u0301']));
  });
  it.each([
    undefined,
    Number.NaN,
    Infinity,
    { x: undefined },
    [undefined],
    Array(1),
    new Date(),
    '\ud800',
    { '\udfff': 1 },
  ])('refuses values outside the canonical JSON domain', (name) => {
    expect(() => canonicalIdentifierName(name)).toThrow();
  });
  it.each(['named', 'symbol'] as const)(
    'refuses ignored %s array members in an identifier name',
    (kind) => {
      const name = [1];
      Object.defineProperty(name, kind === 'named' ? 'extra' : Symbol('extra'), {
        value: 2,
        enumerable: true,
      });
      expect(() => canonicalIdentifierName(name)).toThrow();
    }
  );

  it('rejects cycles rather than producing partial canonical bytes', () => {
    const value: unknown[] = [];
    value.push(value);
    expect(() => canonicalIdentifierName(value)).toThrow();
  });
  it('admits v5 only for the owner-declared kinds and never infers authority from a UUID', () => {
    for (const kind of ENTITY_KINDS) {
      const derived = `${kind}_01890f3e-0000-5000-8000-000000000001`;
      expect(isEntityId(kind, derived)).toBe(
        [
          'ws',
          'th',
          'tu',
          'it',
          'ar',
          'mat',
          'mrev',
          'arev',
          'kr',
          'ksup',
          'cap',
          'aud',
          'pd',
          'krt',
          'wsexp',
          'tok',
          'occ',
        ].includes(kind)
      );
    }
  });
  it.each([
    'ws_old',
    'WS_01890f3e-0000-7000-8000-000000000001',
    'ws_01890F3E-0000-7000-8000-000000000001',
    'ws_01890f3e000070008000000000000001',
    'ws_01890f3e-0000-4000-8000-000000000001',
    'ws_01890f3e-0000-7000-c000-000000000001',
    ' ws_01890f3e-0000-7000-8000-000000000001',
    'ws_01890f3e-0000-7000-8000-000000000001\n',
    'ws_01890f3e-0000-7000-8000-000000000001/extra',
  ])('rejects noncanonical or wrong-version identifiers %s', (id) => {
    expect(isEntityId('ws', id)).toBe(false);
  });
});

const NAMESPACE_VECTORS = {
  occ: '7e8907b8-d4e0-5ac3-b314-e6916f2d99a1',
  tok: 'd14e6a11-830c-5eef-83b9-7367b7b0fa1a',
  wsexp: 'e93015e7-103e-580a-aa06-af89abbd402e',
  ws: '2a8ccba5-18ce-5efd-bbe0-6c02d144bcab',
  th: '8349ef16-494b-5dd6-83cd-1a0249344085',
  tu: '9b217f0e-0e3f-5268-9524-eb4eff3003ad',
  it: 'bcfa9c47-b421-5c73-9212-f4adb994cd0a',
  ar: '306ce47f-0cb7-56e3-b320-d4dd8a5596fb',
  mat: 'c0bf781d-ed55-5444-92d2-917b2d864f87',
  mrev: '6e1d53c8-fc8b-5d32-a604-f7e6512fa9fb',
  arev: 'a40208f9-65c3-5835-a9d9-62bd1f7bb702',
  kr: '3b07f200-5d22-5c31-8b49-5e968b4babb3',
  ksup: '9ec3276c-1448-5461-917c-24974071d721',
  cap: 'f480d436-9bc1-5e40-982b-4704071b354b',
  aud: 'ba383b8c-5047-59df-84ad-af5a1190bdb5',
  pd: 'b244b688-0842-53d5-97cd-c9195190a373',
  krt: '2172f704-7721-5abd-8a53-8859739e521c',
};
