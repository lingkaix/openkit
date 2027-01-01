/** Only codes whose emitters supply public reasons can contribute text. */
const publicReasons = new Set([
  'target_missing',
  'nanohost_host_mismatch',
  'channel_text_archived',
  'model_not_allowed',
  'scheduler_queue_full',
  'agent_work_paused',
  'target_unavailable',
  'agent_not_ready',
  'task_mode_not_delegated',
  'model_not_supported_by_agent',
  'write_access_required',
  'connection_offer_ended',
  'connection_choice_refused',
  'temporarily_unavailable',
  'token_scope_not_for_mcp',
  'human_session_required',
  'access_token_owner_unverified',
  'access_token_not_delegable',
  'access_token_not_rotatable',
  'core.auth.scope_forbidden',
  'workspace_access_denied',
  'invitee_unavailable',
  'invitation_not_pending',
  'registration_unavailable',
  'registration_expiry_invalid',
  // revision_conflict and config_revision_conflict can carry internal errors or configuration IDs.
  'supply_delegation_required',
  'provider_subscription_provider_not_found',
  'provider_subscription_account_slot_invalid',
  'provider_subscription_account_not_found',
  'provider_subscription_account_exists',
  'provider_subscription_login_active',
  'provider_subscription_login_not_active',
  'provider_subscription_login_interaction_mismatch',
  'provider_subscription_codex_request_invalid',
  'provider_subscription_reset_conflict',
  'provider_subscription_account_refresh',
  'provider_subscription_account_not_connected',
  'provider_subscription_sign_in_again',
]);

const publicRefusalsAt503 = new Set([
  'scheduler_unavailable',
  'provider_subscription_provider_unanswered',
  'provider_subscription_quota_unanswered',
]);

/** Classify a failed attempt. Only a stored outcome can settle an earlier unanswered request. */
export function projectOperationFailure({
  status,
  code,
  coreMessage,
  assistantSubmit,
}: {
  status: number;
  code: string | null;
  coreMessage?: string;
  assistantSubmit?: boolean;
}): { kind: 'refused'; reason: string | null } | { kind: 'unknown' } | { kind: 'stopped' } {
  if (!code || coreMessage === undefined || status === 408) return { kind: 'unknown' };
  if (assistantSubmit && status === 499 && code === 'provider_call_aborted')
    return { kind: 'stopped' };
  if (
    code === 'outcome_unknown' ||
    code === 'recovery_required' ||
    code === 'steer_outcome_unknown'
  )
    return { kind: 'unknown' };

  if (status === 503 && assistantSubmit && code === 'policy_admission_unavailable')
    return { kind: 'refused', reason: null };
  const definite = status === 503 && publicRefusalsAt503.has(code);
  if (!definite && !(status >= 400 && status < 500)) return { kind: 'unknown' };
  return {
    kind: 'refused',
    reason: (definite || publicReasons.has(code)) && coreMessage.trim() ? coreMessage : null,
  };
}
