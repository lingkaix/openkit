import { allocateEntityId } from '@openkit/protocol';
import { expect, it } from 'vitest';
import * as schemas from './index.js';
import {
  INTEGRITY_OPERATION_DEFINITIONS,
  IntegrityInvariantResultSchema,
  IntegrityWorkspaceCheckRequestSchema,
  IntegrityWorkspaceCheckResponseSchema,
} from './integrity-operations.js';
import {
  OPERATION_DEFINITIONS,
  operationHttpPath,
  operationToolName,
} from './operation-definitions.js';

it('declares the read-only Workspace integrity contract without a new policy right', () => {
  expect(schemas).toHaveProperty('INTEGRITY_OPERATION_DEFINITIONS', {
    'integrity.workspace.check': expect.objectContaining({
      binding: 'json',
      successStatus: 200,
      mutating: false,
      returnsOneTimeSecret: false,
      scope: { kind: 'body-workspace', field: 'workspaceId' },
      target: { kind: 'workspace' },
      policyOperation: 'audit.read',
      credentials: ['local-user', 'user-session', 'deployment-administrator'],
    }),
  });
});

const workspaceId = allocateEntityId('ws');
const name = 'usage-attribution';
const pass = { name, status: 'pass', recordRefs: [] };
const response = {
  scope: { kind: 'workspace', workspaceId },
  outcome: 'pass',
  results: [pass],
};

it('keeps omitted selection and explicit order without adding defaults', () => {
  expect(IntegrityWorkspaceCheckRequestSchema.parse({ workspaceId })).toEqual({ workspaceId });
  const names = ['terminal-turn-consistency', 'usage-attribution'];
  expect(IntegrityWorkspaceCheckRequestSchema.parse({ workspaceId, names }).names).toEqual(names);
});

it.each([
  {},
  { workspaceId: '' },
  { workspaceId, names: [] },
  { workspaceId, names: ['not-an-invariant'] },
  { workspaceId, names: [name, name] },
  { workspaceId, names: [1] },
  { workspaceId, repair: true },
])('rejects invalid selectors without a fallback: %j', (input) => {
  expect(IntegrityWorkspaceCheckRequestSchema.safeParse(input).success).toBe(false);
});

it.each([
  pass,
  { name, status: 'fail', reason: 'violated', recordRefs: ['call-1'] },
  { name, status: 'unknown', reason: 'incomplete', recordRefs: [] },
  { name, status: 'unknown', reason: 'unreadable', recordRefs: [] },
])('accepts exactly the defined result pair: %j', (result) => {
  expect(IntegrityInvariantResultSchema.parse(result)).toEqual(result);
});

it.each([
  { ...pass, reason: 'violated' },
  { ...pass, recordRefs: ['call-1'] },
  { ...pass, status: 'warn' },
  { ...pass, status: 'fail' },
  { ...pass, status: 'fail', reason: 'incomplete', recordRefs: ['call-1'] },
  { ...pass, status: 'unknown' },
  { ...pass, status: 'unknown', reason: 'stale' },
  { ...pass, status: 'unknown', reason: 'violated' },
  { ...pass, status: 'unknown', reason: 'unreadable', recordRefs: ['call-1'] },
])('rejects invalid status/reason or evidence combinations: %j', (result) => {
  expect(IntegrityInvariantResultSchema.safeParse(result).success).toBe(false);
});

it('discards additive fields at every response level without changing the outcome', () => {
  const input = {
    ...response,
    outcome: 'fail',
    annotation: 'additional',
    scope: { ...response.scope, annotation: 'additional' },
    results: [{ name, status: 'fail', reason: 'violated', recordRefs: ['call-1'], extra: 1 }],
  };
  expect(IntegrityWorkspaceCheckResponseSchema.parse(input)).toEqual({
    scope: response.scope,
    outcome: 'fail',
    results: [{ name, status: 'fail', reason: 'violated', recordRefs: ['call-1'] }],
  });
});

it('validates scope, outcome, nonempty results and unique invariant identity', () => {
  for (const input of [
    { ...response, scope: { kind: 'deployment', workspaceId } },
    { ...response, outcome: 'warn' },
    { ...response, results: [] },
    { ...response, results: [pass, pass] },
  ]) {
    expect(IntegrityWorkspaceCheckResponseSchema.safeParse(input).success).toBe(false);
  }
  const results = [{ ...pass, name: 'terminal-turn-consistency' }, pass];
  expect(IntegrityWorkspaceCheckResponseSchema.parse({ ...response, results }).results).toEqual(
    results
  );
});

it('keeps the unfinished family out of discovery and derives only its intended spelling', () => {
  const id = 'integrity.workspace.check';
  expect(OPERATION_DEFINITIONS).not.toHaveProperty(id);
  expect(operationHttpPath(id)).toBe('/api/app/operations/integrity.workspace.check');
  expect(operationToolName(id)).toBe('integrity_workspace_check');
  expect(INTEGRITY_OPERATION_DEFINITIONS[id].inputSchema).toBe(
    IntegrityWorkspaceCheckRequestSchema
  );
  expect(INTEGRITY_OPERATION_DEFINITIONS[id].outputSchema).toBe(
    IntegrityWorkspaceCheckResponseSchema
  );
});
