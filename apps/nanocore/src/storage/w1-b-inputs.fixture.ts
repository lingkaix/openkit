import { createHash } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import {
  identity,
  imageDigest,
  objectId,
} from '../test-support/core-write-witness-image.fixture.js';
import { physicalEpoch, targetId } from './core-write-witness-host.fixture.js';
export const acquireInput = {
  kind: 'upsert',
  targetId,
  object: {
    id: objectId,
    kind: 'image',
    want: 'run',
    spec: { operation: 'acquire', imageReference: imageDigest },
  },
};
const body = Buffer.from('FROM scratch\n');
const digest = `sha256:${createHash('sha256').update(body).digest('hex')}`;
export const buildInput = {
  kind: 'upsert',
  targetId,
  object: {
    id: objectId,
    kind: 'image',
    want: 'run',
    spec: {
      operation: 'build',
      contextRef: 'source',
      contextDigest: imageDigest,
      dockerfileDigest: digest,
      dockerfileByteLength: body.length,
      arguments: {},
      argumentsDigest: imageDigest,
      egress: [],
      layerLimit: 4,
      outputLimitBytes: 1048576,
      timeLimitSeconds: 60,
    },
  },
  blob: { digest, byteLength: body.length, contentBase64: body.toString('base64') },
  settlementMeta: { ...identity, operation: 'image.build' },
};
export const sandboxSpec = (deleteRequestId = 'a'.repeat(64)) => {
  const incarnationId = allocateEntityId('sbxi');
  const attemptId = allocateEntityId('attempt');
  return {
    incarnationId,
    sandboxId: incarnationId,
    attemptId,
    leaseId: attemptId,
    packageSnapshotId: 'pkg_ds',
    backendSessionId: incarnationId,
    originPhysicalEpoch: physicalEpoch,
    createRequestId: createHash('sha256').update(incarnationId).digest('hex'),
    deleteRequestId,
    imageDigest,
    sandboxBindingRef: `bind-${incarnationId}`,
    sandboxIntegrationBindingRef: `int-${incarnationId}`,
    policyIntent: { additionalNetworkEndpoints: [], additionalFilesystemGrants: [] },
    storage: {
      attachmentGeneration: 1,
      layoutDigest: imageDigest,
      scopeDigest: imageDigest,
      storageRef: `wst_${incarnationId}`,
      targets: [{ target: '/openkit/threads', volumeRef: `vol_${incarnationId}` }],
    },
  };
};
