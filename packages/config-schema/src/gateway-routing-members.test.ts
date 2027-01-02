// Gateway route layers §§1, 4. The marked chat format is independent of transcription.
import { expect, it } from 'vitest';
import { GatewayConfigV1Schema } from './config-kinds.js';
import { GATEWAY_MAX_NESTED_PLAN_ENTRIES } from './gateway.js';
import {
  AuthoredConfigRequiredFeaturesSchema,
  listRequiredFeatureDefinitions,
} from './schema-evolution.js';

const feature = 'gateway.routing.v1';
const direct = { id: 'local', providerProfileId: 'profile', providerModel: 'native' };
const link = { id: 'via', logicalModelId: 'pool' };
function model(id: string, routes: unknown[], routing?: unknown) {
  return {
    id,
    displayName: id,
    routes,
    contextManagement: [{ type: 'compaction', compactThreshold: 8000 }],
    ...(routing ? { routing } : {}),
  };
}
const document = (...logicalModels: unknown[]) => ({
  schemaVersion: 1,
  requiredFeatures: [feature],
  logicalModels,
});

it('registers routing for the Gateway reader alone and requires the marker even for an empty inventory', () => {
  expect(listRequiredFeatureDefinitions()).toContainEqual(
    expect.objectContaining({ id: feature, status: 'active' })
  );
  expect(AuthoredConfigRequiredFeaturesSchema.safeParse([feature]).success).toBe(false);
  expect(GatewayConfigV1Schema.safeParse({ schemaVersion: 1 }).success).toBe(false);
  expect(
    GatewayConfigV1Schema.safeParse({
      ...document(),
      requiredFeatures: [feature, 'gateway.future'],
    }).success
  ).toBe(false);
  expect(GatewayConfigV1Schema.parse(document())).toMatchObject({
    enabled: true,
    logicalModels: [],
  });
});

it('retains an empty logical route as a valid default and title binding', () => {
  expect(
    GatewayConfigV1Schema.parse({
      ...document(model('empty', [])),
      defaultLogicalModelId: 'empty',
      titleLogicalModelId: 'empty',
    })
  ).toMatchObject({
    defaultLogicalModelId: 'empty',
    titleLogicalModelId: 'empty',
    logicalModels: [{ id: 'empty', routes: [] }],
  });
});

it('requires a speech route list and keeps failover independent of layered chat routing', () => {
  const chat = document(
    model('root', [link], { strategy: 'smart' }),
    model('pool', [direct], { strategy: 'rotate' })
  );
  const transcription = {
    routing: { autoFailover: false },
    routes: [direct, { ...direct, id: 'second' }],
  };
  expect(GatewayConfigV1Schema.parse({ ...chat, transcription }).transcription).toEqual(
    transcription
  );
  expect(
    GatewayConfigV1Schema.parse({ ...chat, transcription: { routes: [direct] } }).transcription
      ?.routes
  ).toEqual([direct]);
  const bare = GatewayConfigV1Schema.safeParse({ ...chat, transcription: direct });
  expect(bare.success).toBe(false);
  expect(bare.error?.issues).toContainEqual(
    expect.objectContaining({ code: 'invalid_type', path: ['transcription', 'routes'] })
  );
  expect(
    GatewayConfigV1Schema.safeParse({ ...chat, transcription: { routes: [link] } }).success
  ).toBe(false);
});

const parent = model('root', [link, direct], { strategy: 'manual', pick: 'via' });
const pool = model('pool', [{ ...direct, id: 'inside' }], { strategy: 'order' });
// Compare each rejection with a valid graph so refusal of the new feature alone can never pass.
it.each([
  ['cyclic references', parent, model('pool', [{ id: 'back', logicalModelId: 'root' }])],
  ['a dangling reference', model('root', [{ ...link, logicalModelId: 'absent' }]), pool],
  ['a mixed target', model('root', [{ ...direct, logicalModelId: 'pool' }]), pool],
  [
    'an incomplete concrete target',
    model('root', [{ id: 'partial', providerProfileId: 'profile' }]),
    pool,
  ],
  [
    'a pick below the direct children',
    { ...parent, routing: { strategy: 'manual', pick: 'inside' } },
    pool,
  ],
  [
    'a pick on a non-manual strategy',
    { ...parent, routing: { strategy: 'rotate', pick: 'via' } },
    pool,
  ],
  ['an unknown strategy', { ...parent, routing: { strategy: 'weighted' } }, pool],
  [
    'the retired chat switch',
    { ...parent, routing: { strategy: 'order', autoFailover: true } },
    pool,
  ],
  ['duplicate sibling ids', model('root', [link, { ...direct, id: 'via' }]), pool],
] as const)('admits the direct manual choice but rejects %s', (_name, root, child) => {
  const valid = GatewayConfigV1Schema.safeParse(document(parent, pool));
  const invalid = GatewayConfigV1Schema.safeParse(document(root, child));
  expect({ admitted: valid.success, refused: !invalid.success }).toEqual({
    admitted: true,
    refused: true,
  });
  expect(valid.data?.logicalModels[0]).toMatchObject(parent);
});

it('accepts a nested plan of 256 entries, refuses 257 naming the model and limit, and leaves flat direct models unbounded', () => {
  expect(GATEWAY_MAX_NESTED_PLAN_ENTRIES).toBe(256);
  const flat = (id: string, count: number) =>
    model(
      id,
      Array.from({ length: count }, (_, i) => ({
        id: `r${i}`,
        providerProfileId: 'profile',
        providerModel: `m${i}`,
      }))
    );

  // Direct-only model with 257 concrete routes stays valid (migrated flat files stay valid).
  const flat257 = GatewayConfigV1Schema.safeParse(document(flat('flat-257', 257)));
  expect(flat257.success).toBe(true);

  // Nested model referencing 128-leaf pool twice = exactly 256 expanded entries (repeated counted).
  const pool128 = flat('pool-128', 128);
  const ok256 = model('nested-256', [
    { id: 'first', logicalModelId: 'pool-128' },
    { id: 'second', logicalModelId: 'pool-128' },
  ]);
  expect(GatewayConfigV1Schema.safeParse(document(ok256, pool128)).success).toBe(true);

  // Non-default nested model expanding to 257 entries is refused naming the model and 256.
  const bad257 = model('nested-257', [
    { id: 'first', logicalModelId: 'pool-128' },
    { id: 'second', logicalModelId: 'pool-128' },
    { id: 'extra', providerProfileId: 'profile', providerModel: 'extra' },
  ]);
  const refused = GatewayConfigV1Schema.safeParse(document(ok256, bad257, pool128));
  expect(refused.success).toBe(false);
  expect(
    refused.error?.issues.some(
      (issue) => issue.message.includes('nested-257') && issue.message.includes('256')
    )
  ).toBe(true);
});

it('refuses a 40-level doubling nested graph quickly without expanding it and keeps cycle messages distinct', () => {
  const doubling = Array.from({ length: 40 }, (_, i) =>
    model(
      `m${i}`,
      i === 39
        ? [{ id: 'leaf', providerProfileId: 'profile', providerModel: 'native' }]
        : [
            { id: 'a', logicalModelId: `m${i + 1}` },
            { id: 'b', logicalModelId: `m${i + 1}` },
          ]
    )
  );
  const startedAt = performance.now();
  const parsed = GatewayConfigV1Schema.safeParse({
    schemaVersion: 1,
    enabled: true,
    requiredFeatures: [feature],
    defaultLogicalModelId: 'm0',
    logicalModels: doubling,
  });
  const elapsedMs = performance.now() - startedAt;
  expect(parsed.success).toBe(false);
  expect(elapsedMs).toBeLessThan(200);
  expect(
    parsed.error?.issues.some(
      (issue) => issue.message.includes('m0') && issue.message.includes('256')
    )
  ).toBe(true);

  // Cycles retain only their cycle refusal message and do not add a nested-plan limit issue.
  const cycle = GatewayConfigV1Schema.safeParse(
    document(
      model('cyc-a', [{ id: 'to-b', logicalModelId: 'cyc-b' }]),
      model('cyc-b', [{ id: 'to-a', logicalModelId: 'cyc-a' }])
    )
  );
  expect(cycle.success).toBe(false);
  expect(
    cycle.error?.issues.some((i) => i.message.includes('Cyclic logical model reference'))
  ).toBe(true);
  expect(cycle.error?.issues.some((i) => i.message.includes('256'))).toBe(false);
});

it('refuses a doubling nested graph whose leaf logical model has routes: [] with its name and limit', () => {
  const emptyLeafDoubling = Array.from({ length: 21 }, (_, i) =>
    model(
      `e${i}`,
      i === 20
        ? []
        : [
            { id: 'a', logicalModelId: `e${i + 1}` },
            { id: 'b', logicalModelId: `e${i + 1}` },
          ]
    )
  );
  const startedAt = performance.now();
  const parsed = GatewayConfigV1Schema.safeParse({
    schemaVersion: 1,
    enabled: true,
    requiredFeatures: [feature],
    defaultLogicalModelId: 'e0',
    logicalModels: emptyLeafDoubling,
  });
  const elapsedMs = performance.now() - startedAt;
  expect(parsed.success).toBe(false);
  expect(elapsedMs).toBeLessThan(200);
  expect(
    parsed.error?.issues.some(
      (issue) => issue.message.includes('e0') && issue.message.includes('256')
    )
  ).toBe(true);
});

it('accepts routes: "preset" on pro, core, flash, and lite and refuses "shipped", non-preset IDs, unknown strings, and manual pick', () => {
  for (const tierId of ['pro', 'core', 'flash', 'lite'] as const) {
    const ok = GatewayConfigV1Schema.safeParse(
      document({
        id: tierId,
        displayName: tierId,
        routing: { strategy: 'smart' },
        contextManagement: [{ type: 'compaction', compactThreshold: 48_000 }],
        routes: 'preset',
      })
    );
    expect(ok.success, `expected routes: "preset" to pass for ${tierId}`).toBe(true);
  }

  const legacyShipped = GatewayConfigV1Schema.safeParse(
    document({
      id: 'core',
      displayName: 'Core',
      contextManagement: [{ type: 'compaction', compactThreshold: 48_000 }],
      routes: 'shipped',
    })
  );
  expect(legacyShipped.success).toBe(false);
  expect(
    legacyShipped.error?.issues.some(
      (issue) =>
        issue.path.join('.') === 'logicalModels.0.routes' &&
        issue.message.includes('"shipped"') &&
        issue.message.includes('"preset"')
    )
  ).toBe(true);

  const wrongId = GatewayConfigV1Schema.safeParse(
    document({
      id: 'custom',
      displayName: 'Custom',
      contextManagement: [{ type: 'compaction', compactThreshold: 48_000 }],
      routes: 'preset',
    })
  );
  expect(wrongId.success).toBe(false);
  expect(
    wrongId.error?.issues.some(
      (issue) => issue.message.includes('custom') && issue.message.includes('pro')
    )
  ).toBe(true);

  const unknownString = GatewayConfigV1Schema.safeParse(
    document({
      id: 'core',
      displayName: 'Core',
      contextManagement: [{ type: 'compaction', compactThreshold: 48_000 }],
      routes: 'auto',
    })
  );
  expect(unknownString.success).toBe(false);

  const withPick = GatewayConfigV1Schema.safeParse(
    document({
      id: 'core',
      displayName: 'Core',
      routing: { strategy: 'manual', pick: 'a' },
      contextManagement: [{ type: 'compaction', compactThreshold: 48_000 }],
      routes: 'preset',
    })
  );
  expect(withPick.success).toBe(false);

  // Doubling graph ending at a preset tier still respects the 256-entry nested limit.
  const presetDoubling = [
    ...Array.from({ length: 20 }, (_, i) =>
      model(`s${i}`, [
        { id: 'a', logicalModelId: i === 19 ? 'core' : `s${i + 1}` },
        { id: 'b', logicalModelId: i === 19 ? 'core' : `s${i + 1}` },
      ])
    ),
    {
      id: 'core',
      displayName: 'Core',
      contextManagement: [{ type: 'compaction', compactThreshold: 48_000 }],
      routes: 'preset',
    },
  ];
  const bounded = GatewayConfigV1Schema.safeParse({
    schemaVersion: 1,
    enabled: true,
    requiredFeatures: [feature],
    defaultLogicalModelId: 's0',
    logicalModels: presetDoubling,
  });
  expect(bounded.success).toBe(false);
  expect(
    bounded.error?.issues.some(
      (issue) => issue.message.includes('s0') && issue.message.includes('256')
    )
  ).toBe(true);
});
