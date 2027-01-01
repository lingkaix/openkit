import { describe, expect, it } from 'vitest';
import { projectOperationFailure } from './index.js';

describe('operation failures', () => {
  it.each([
    [409, 'target_missing', 'Choose another recipient.'],
    [409, 'nanohost_host_mismatch', 'Compare the Host with the server configuration.'],
    [
      409,
      'channel_text_archived',
      'This Workspace is archived and still holds message text. Open the Workspace again, then close the pair.',
    ],
    [429, 'temporarily_unavailable', 'Wait a minute.'],
    [503, 'scheduler_unavailable', 'Nothing was started.'],
    [503, 'provider_subscription_provider_unanswered', 'Wait and try later.'],
    [503, 'provider_subscription_quota_unanswered', 'No reset was used.'],
  ] as const)('keeps the public reason for %i %s', (status, code, coreMessage) => {
    expect(projectOperationFailure({ status, code, coreMessage })).toEqual({
      kind: 'refused',
      reason: coreMessage,
    });
  });

  it.each([
    [409, 'outcome_unknown'],
    [409, 'recovery_required'],
    [409, 'steer_outcome_unknown'],
    [408, 'target_missing'],
    [503, 'provider_subscription_vault_unavailable'],
    [500, 'provider_subscription_quota_unanswered'],
    [500, 'provider_call_aborted'],
    [403, null],
  ] as const)('cannot settle a write from %i %s', (status, code) => {
    expect(
      projectOperationFailure({ status, code, coreMessage: 'Detail', assistantSubmit: true })
    ).toEqual({ kind: 'unknown' });
  });

  it.each([
    [403, 'INVALID_PASSWORD'],
    [499, 'provider_call_aborted'],
    [503, 'scheduler_unavailable'],
  ] as const)('requires a parsed Core answer even for %i %s', (status, code) => {
    expect(projectOperationFailure({ status, code, assistantSubmit: true })).toEqual({
      kind: 'unknown',
    });
  });

  it('only a stored Assistant stop proves the message was stopped', () => {
    const error = { status: 499, code: 'provider_call_aborted', coreMessage: 'Private detail' };
    expect(projectOperationFailure({ ...error, assistantSubmit: true })).toEqual({
      kind: 'stopped',
    });
    expect(projectOperationFailure(error)).toEqual({ kind: 'refused', reason: null });
  });

  it('an unavailable Policy can follow storage for a Worker but precedes an Assistant send', () => {
    const error = { status: 503, code: 'policy_admission_unavailable', coreMessage: 'Detail' };
    expect(projectOperationFailure(error)).toEqual({ kind: 'unknown' });
    expect(projectOperationFailure({ ...error, assistantSubmit: true })).toEqual({
      kind: 'refused',
      reason: null,
    });
  });

  it.each([
    ['future_refusal', 'Unknown text'],
    ['invalid_request', 'Parser detail'],
    ['revision_conflict', 'Internal read failure'],
    ['config_revision_conflict', 'Internal configuration key'],
    ['target_missing', '   '],
  ])('leaves the page to explain %s', (code, coreMessage) => {
    expect(projectOperationFailure({ status: 409, code, coreMessage })).toEqual({
      kind: 'refused',
      reason: null,
    });
  });
});
