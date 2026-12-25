// Gateway route layers §§1, 4. The marked chat format is independent of transcription.
import { expect, it } from 'vitest';
import { GatewayConfigSchema } from './gateway.js';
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
  expect(GatewayConfigSchema.safeParse({ schemaVersion: 1 }).success).toBe(false);
  expect(
    GatewayConfigSchema.safeParse({ ...document(), requiredFeatures: [feature, 'gateway.future'] })
      .success
  ).toBe(false);
  expect(GatewayConfigSchema.parse(document())).toMatchObject({ enabled: true, logicalModels: [] });
});

it('retains an empty logical route as a valid default and title binding', () => {
  expect(
    GatewayConfigSchema.parse({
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

it('keeps speech failover and the single speech target form independent of layered chat routing', () => {
  const chat = document(
    model('root', [link], { strategy: 'smart' }),
    model('pool', [direct], { strategy: 'rotate' })
  );
  const transcription = {
    routing: { autoFailover: false },
    routes: [direct, { ...direct, id: 'second' }],
  };
  expect(GatewayConfigSchema.parse({ ...chat, transcription }).transcription).toEqual(
    transcription
  );
  expect(
    GatewayConfigSchema.parse({ ...chat, transcription: direct }).transcription?.routes
  ).toEqual([direct]);
  expect(
    GatewayConfigSchema.safeParse({ ...chat, transcription: { routes: [link] } }).success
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
  const valid = GatewayConfigSchema.safeParse(document(parent, pool));
  const invalid = GatewayConfigSchema.safeParse(document(root, child));
  expect({ admitted: valid.success, refused: !invalid.success }).toEqual({
    admitted: true,
    refused: true,
  });
  expect(valid.data?.logicalModels[0]).toMatchObject(parent);
});
