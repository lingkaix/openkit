import { expect, it } from 'vitest';
import {
  ControlNanoHostFirstSubmissionInputSchema,
  ControlNanoHostMaterializationPreparationInputSchema,
} from './core-journal-codecs.js';

const epoch = 'hepoch_00000000-0000-7000-8000-000000000001';
const otherEpoch = 'hepoch_00000000-0000-7000-8000-000000000002';

it.each([
  {
    name: 'materialization target',
    schema: ControlNanoHostMaterializationPreparationInputSchema.shape.target,
    coordinates: {
      targetId: 'epoch-target',
      identityId: 'epoch-host',
      deploymentId: 'epoch-deployment',
      connectionGeneration: 1,
    },
  },
  {
    name: 'first-submission placement',
    schema: ControlNanoHostFirstSubmissionInputSchema.shape.placement,
    coordinates: {
      runtimeTargetId: 'epoch-target',
      identityId: 'epoch-host',
      deploymentId: 'epoch-deployment',
      connectionGeneration: 1,
    },
  },
])(
  'accepts only live Host Epoch IDs in the public Core $name schema',
  ({ schema, coordinates }) => {
    // Exercise the actual exported boundary component, not a copied validator.
    expect(schema.parse({ ...coordinates, physicalEpoch: epoch }).physicalEpoch).toBe(epoch);
    expect(schema.safeParse({ ...coordinates, physicalEpoch: 'a'.repeat(64) }).success).toBe(false);
    expect(schema.safeParse({ ...coordinates, physicalEpoch: 'pre-witness' }).success).toBe(false);
    expect(schema.parse({ ...coordinates, physicalEpoch: otherEpoch }).physicalEpoch).toBe(
      otherEpoch
    );
  }
);
