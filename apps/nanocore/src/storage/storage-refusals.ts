/**
 * Closed catalog of public refusals that a storage operation may return across the worker boundary.
 *
 * Each code has one fixed HTTP status and one fixed message. Message text never carries caller
 * input, identifiers, paths, or driver errors. An owner adds its codes in its own section below.
 */
export const APPROVED_STORAGE_REFUSALS = {
  // Shared
  invalid_request: { status: 400, message: 'Invalid request.' },
  secret_input_not_supported: { status: 400, message: 'Secret answers are not supported.' },
  cascade_confirmation_required: {
    status: 409,
    message: 'This also affects other work or pages. Look at what is affected and confirm.',
  },
  goal_closed: { status: 409, message: 'The Goal is stopping or has ended.' },
  goal_not_active: {
    status: 409,
    message:
      'The Goal gives out no work now: it waits for a decision of a person, is stopping, or has ended.',
  },
  task_ended: {
    status: 409,
    message: 'The Task of this Thread is stopping or has ended. New work needs a new Task.',
  },
  goal_domain_invalid: {
    status: 400,
    message:
      'The Goal domain must end with this Goal and may only name this Goal, its Workspace, or a Thread or Turn that you can read. It cannot limit how often it is used.',
  },
  goal_request_open: {
    status: 409,
    message: 'A person has not decided about the proposed Plan yet.',
  },
  goal_evidence_unavailable: {
    status: 409,
    message:
      'Some evidence is missing, changed, not visible to everybody who can read the Goal, or of a kind that Core cannot check here. Name it as unresolved work.',
  },
  goal_workspace_visibility_required: {
    status: 409,
    message:
      'Goal work is visible to the whole Workspace. Share the selected material, or work in private and share the result.',
  },
  goal_attachment_unavailable: {
    status: 409,
    message: 'This attachment is no longer available.',
  },
  goal_evidence_missing: {
    status: 409,
    message:
      'The active Plan asks for evidence. Name the evidence, or repeat each piece that the Plan asks for, word for word, as unresolved work.',
  },
  coordinator_required: {
    status: 403,
    message: 'The Coordinator hands in the result of a Goal; a person decides about its request.',
  },
  goal_request_stale: {
    status: 409,
    message: 'The Goal changed, so this request can no longer be approved. Nothing was approved.',
  },
  card_cancelled: { status: 409, message: 'The Goal card is stopping or cancelled.' },
  goal_task_not_allowed: {
    status: 403,
    message:
      'Only the person responsible for this Goal can continue its Task. You can start a Task of your own.',
  },
  agent_start_conflict: { status: 409, message: 'Chat Agent cannot start at this revision.' },
  workspace_access_denied: { status: 403, message: 'Workspace access denied.' },
  pending_request_forbidden: { status: 403, message: 'Pending request access denied.' },
  forbidden: { status: 403, message: 'Operation is not permitted.' },
  human_session_required: {
    status: 403,
    message: 'Only a signed-in person can do this. Sign in to OpenKit in the Web and do it there.',
  },
  pending_request_not_found: { status: 404, message: 'Pending request not found.' },
  not_found: { status: 404, message: 'Requested record not found.' },
  conflict: { status: 409, message: 'Operation conflict.' },
  idempotency_key_conflict: {
    status: 409,
    message: 'The requestId was already used for different command input.',
  },
  pending_request_conflict: { status: 409, message: 'Pending request version conflict.' },
  pending_request_already_decided: {
    status: 409,
    message: 'Pending request has already been decided.',
  },
  pending_request_not_approved: {
    status: 409,
    message: 'Pending request has not been approved.',
  },
  pending_request_used: {
    status: 409,
    message: 'The approval was already used. Inspect its outcome; the command does not run again.',
  },
  pending_request_expired: { status: 409, message: 'Pending request has expired.' },
  pending_request_not_expired: {
    status: 409,
    message: 'Pending request has not reached its expiry deadline yet.',
  },
  request_limit_reached: {
    status: 409,
    message: 'Too many requests of this Thread already wait for a person. Nothing was recorded.',
  },
  turn_not_active: {
    status: 409,
    message: 'The Turn does not run any more. Nothing was recorded.',
  },
  pending_request_parent_invalid: {
    status: 409,
    message: 'Pending request parent state is not active.',
  },
  recovery_required: {
    status: 409,
    message: 'Recovery is required before retrying this operation.',
  },
  policy_no_administrator_left: {
    status: 409,
    message:
      'If this person is disabled, nobody could change the Policy any more. First withdraw the restriction of another active person, or register one more person.',
  },

  // Light Apps
  action_export_protected: {
    status: 403,
    message:
      'This App exports an Action, and a rule restricts Actions for you, so you cannot change or remove it. You can make changes that leave this Action as it is. Somebody without that restriction can make this change.',
  },
  validation_failed: { status: 400, message: 'Light App validation failed.' },
  schema_stale: { status: 409, message: 'The Light App schema revision is stale.' },
  limit_exceeded: { status: 400, message: 'Light App limit exceeded.' },
  unsupported_operation: { status: 400, message: 'The Light App does not support this operation.' },
  unavailable: { status: 503, message: 'Light App authority is unavailable.' },

  // History
  thread_busy: {
    status: 409,
    message:
      'Thread already has a nonterminal Turn. Wait for it to finish or interrupt it before submitting again.',
  },
  shared_thread_required: {
    status: 409,
    message: 'A Task needs a Thread that the whole Workspace can see.',
  },
  private_artifact: {
    status: 409,
    message:
      'More people could read this Artifact here than where it comes from. To share it, add it to the files of the Workspace.',
  },
  steer_target_stale: {
    status: 409,
    message: 'The Turn does not run any more, so its Worker cannot take this instruction.',
  },
  shared_conversation_required: {
    status: 409,
    message:
      'What is told in a private conversation stays there. Tell it where the whole Workspace can read it, or add it to the notebook yourself.',
  },
  turn_not_interruptible: { status: 409, message: 'The Turn has already ended.' },
  request_executing: {
    status: 409,
    message: 'An approved request is still executing. Try again after it has a result.',
  },

  // Workspace
  workspace_frozen: { status: 409, message: 'Workspace is temporarily frozen.' },
  workspace_lifecycle_conflict: {
    status: 409,
    message: 'Workspace state does not permit this operation.',
  },
  workspace_not_quarantined: {
    status: 409,
    message:
      'Core can only retire a Workspace that is in use and that it holds because a check of its data failed.',
  },
  workspace_deletion_blocked: { status: 409, message: 'Workspace deletion is blocked.' },
  workspace_owner_transfer_required: {
    status: 409,
    message: 'Workspace ownership must be transferred first.',
  },
  workspace_invitation_not_pending: {
    status: 409,
    message: 'This invitation ended. Ask for a new one.',
  },
  workspace_invitee_unavailable: {
    status: 409,
    message:
      'This person cannot be invited now. Look at the members and the open invitations. If they are in neither, ask the administrator.',
  },
  revision_conflict: {
    status: 409,
    message: 'This record changed. Reload it and try again.',
  },
  workspace_deletion_in_progress: {
    status: 409,
    message: 'Another deletion request owns this Workspace.',
  },
  quick_chat_not_shareable: {
    status: 409,
    message: 'Personal Workspaces cannot be shared.',
  },

  // Files
  source_digest_mismatch: {
    status: 400,
    message: 'Source content does not match its declared digest.',
  },
  stale: { status: 409, message: 'The exact source is no longer current.' },
  sensitive_content: { status: 409, message: 'Sensitive content cannot be used here.' },

  // Identity
  registration_forbidden: {
    status: 403,
    message: 'Registration invitation requires current authority.',
  },
  registration_unavailable: {
    status: 409,
    message: 'Registration is unavailable for this account.',
  },
  registration_expiry_invalid: { status: 400, message: 'Registration requires a future expiry.' },
  registration_invalid: {
    status: 400,
    message: 'Registration invitation is invalid or expired.',
  },
  bootstrap_incomplete: { status: 403, message: 'Server bootstrap is incomplete.' },
  user_disabled: { status: 403, message: 'User is disabled.' },
  session_invalid: { status: 401, message: 'Unauthorized' },
  session_not_fresh: { status: 403, message: 'Session is not fresh' },
  last_account: { status: 400, message: "You can't unlink your last account" },
  credential_account_not_found: { status: 400, message: 'Credential account not found' },
  password_already_set: { status: 400, message: 'User already has a password set' },
  account_not_found: { status: 400, message: 'Account not found' },
  deployment_admin_required: {
    status: 403,
    message: 'Current deployment administrator authority is required.',
  },
  access_token_owner_invalid: {
    status: 400,
    message: 'Access token owner must be an exact active canonical user.',
  },
  'core.auth.scope_forbidden': {
    status: 403,
    message: 'Access token scope does not allow this request.',
  },
  access_token_owner_unverified: {
    status: 409,
    message:
      "The owner's membership in the chosen Workspaces could not be confirmed. No Token was made. Check the membership, then try again.",
  },
  access_token_not_delegable: {
    status: 409,
    message: 'Only a current administrator Token can get this. Create one.',
  },
  access_token_not_rotatable: {
    status: 409,
    message: 'This Token cannot be rotated. Create a new one.',
  },
  access_token_not_found: { status: 404, message: 'Access token not found or not rotatable.' },
  access_token_default_invalid: {
    status: 400,
    message: 'Default token must be an owned usable server-admin token.',
  },
  membership_list_limit: {
    status: 400,
    message: 'Workspace membership query exceeds its limit.',
  },
  local_identity_unavailable: {
    status: 409,
    message: 'Canonical local User authority is missing or ambiguous.',
  },

  // Hosts
  nanohost_fenced: {
    status: 409,
    message:
      'This NanoHost is fenced for good. A new NanoHost needs an identity of its own: change nanohost.identityId, restart Core and enroll it.',
  },
  nanohost_stale_host_sequence: {
    status: 409,
    message: 'NanoHost readiness hostSequence is stale.',
  },
  runtime_target_refused: {
    status: 409,
    message: 'NanoHost RuntimeTarget transition refused.',
  },
  nanohost_object_protocol_fault: {
    status: 409,
    message: 'NanoHost desired-object protocol validation refused the request.',
  },
  nanohost_object_set_bound_exceeded: {
    status: 409,
    message: 'NanoHost desired-object set bound was exceeded.',
  },
  nanohost_object_spec_conflict: {
    status: 409,
    message: 'NanoHost desired-object specification conflicts with stored state.',
  },
  nanohost_object_sync_rejected: {
    status: 409,
    message: 'NanoHost object exchange snapshot was rejected.',
  },
  nanohost_object_session_mismatch: {
    status: 409,
    message: 'NanoHost session tenure does not match the active Host authority.',
  },
  nanohost_object_payload_too_large: {
    status: 413,
    message: 'NanoHost desired-object body exceeds the permitted size limit.',
  },
  nanohost_image_settlement_conflict: {
    status: 409,
    message: 'Prepared Worker image settlement conflicts with stored state.',
  },

  // Execution
  automation_not_found: {
    status: 404,
    message: 'Automation not found.',
  },
  automation_conflict: {
    status: 409,
    message: 'Automation mutation conflict.',
  },
  automation_limited_thread_forbidden: {
    status: 403,
    message:
      'You cannot start this schedule or change its instruction or its Thread, because you cannot read its Thread. You can pause it, change its times, or delete it.',
  },
  automation_member_required_to_start: {
    status: 403,
    message:
      'Only an active member of this Workspace can start a schedule, because its runs use the rights of that member.',
  },
  automation_running_for_other_person: {
    status: 409,
    message:
      'This schedule runs for another person. Pause it first, then change it, and then start it again.',
  },
  automation_unavailable: {
    status: 503,
    message: 'Workspace schedules are temporarily unavailable.',
  },
  core_journal_operation_pending: {
    status: 503,
    message: 'Core journal operation requires migration to the shared storage path.',
  },
  attempt_not_stopped: {
    status: 409,
    message:
      'This attempt still runs or has ended. Only a stopped attempt that still waits for its Host can be abandoned.',
  },
  attempt_scopes_mismatch: {
    status: 409,
    message:
      'Name every scope and every missing handoff that administration.cleanup-read shows for this attempt, and no others.',
  },
  scheduler_admission_conflict: {
    status: 409,
    message: 'Scheduler admission conflicts with current state.',
  },
  scheduler_admission_not_found: {
    status: 404,
    message: 'Scheduler admission entry not found.',
  },
  scheduler_queue_full: {
    status: 409,
    message:
      'Too many Turns already wait for a Worker on this server. Nothing was stored. Ask again when one of them has started.',
  },
  backend_session_not_found: {
    status: 404,
    message: 'Worker backend session not found.',
  },
  backend_session_refused: {
    status: 409,
    message: 'Worker backend session transition refused.',
  },
  worker_storage_not_found: {
    status: 404,
    message: 'Worker storage association was not found.',
  },
  candidate_conflict: {
    status: 409,
    message: 'Worker environment candidate conflict.',
  },
  worker_storage_unauthorized: {
    status: 403,
    message: 'Worker storage operation is not authorized.',
  },
  worker_storage_cross_workspace: {
    status: 403,
    message: 'Worker storage cannot cross Workspaces.',
  },
  worker_storage_review_conflict: {
    status: 409,
    message: 'Independent review cannot reuse contributor storage.',
  },
  worker_storage_layout_conflict: {
    status: 409,
    message: 'Worker storage layout is incompatible.',
  },
  worker_storage_occupied: {
    status: 409,
    message: 'Worker storage occupancy conflicts with the requested operation.',
  },
  worker_storage_purge_blocked: {
    status: 409,
    message: 'Worker storage still has an attachment or surviving reference.',
  },
  worker_storage_conflict: {
    status: 409,
    message: 'Worker storage revision changed.',
  },
  worker_storage_fenced: {
    status: 409,
    message: 'Worker storage is fenced.',
  },
  work_input_conflict: {
    status: 409,
    message: 'Staged work input conflicts with an existing record.',
  },
  worker_checkpoint_not_found: {
    status: 404,
    message: 'Worker checkpoint not found.',
  },
  worker_checkpoint_conflict: {
    status: 409,
    message: 'Worker checkpoint conflicts with its terminal state.',
  },
  worker_recovery_stale: {
    status: 409,
    message: 'The original worker attempt is no longer eligible for retry.',
  },
  execution_attempt_not_found: {
    status: 404,
    message: 'Execution attempt not found.',
  },
  execution_attempt_refused: {
    status: 409,
    message: 'Execution attempt transition refused.',
  },
  execution_attempt_placement_held: {
    status: 409,
    message: 'Execution placement has an unresolved writer.',
  },

  // Vault
  vault_reference_not_found: {
    status: 404,
    message: 'Vault reference not found.',
  },
  vault_reference_inactive: {
    status: 409,
    message: 'Vault reference is not active.',
  },
  vault_reference_conflict: {
    status: 409,
    message: 'Vault reference state conflict.',
  },
  vault_reference_edit_widening_forbidden: {
    status: 400,
    message:
      'Vault item limits can only be strictly narrowed without replacing the secret value; use full replacement (vault.secret-rotate) to keep or widen limits.',
  },
  vault_grant_not_found: {
    status: 404,
    message: 'Vault grant not found.',
  },
  vault_grant_not_active: {
    status: 409,
    message: 'Vault grant is not active.',
  },
  vault_grant_conflict: {
    status: 409,
    message: 'Vault grant conflicts with the stored record.',
  },
  vault_grant_narrow_invalid: {
    status: 400,
    message: 'Vault grant narrowing constraints are invalid.',
  },
  vault_use_not_found: {
    status: 404,
    message: 'Vault use record not found.',
  },
  vault_use_conflict: {
    status: 409,
    message: 'Vault use record conflicts with the stored record.',
  },
  credential_family_busy: {
    status: 409,
    message: 'Credential family is busy.',
  },
  vault_storage_unavailable: {
    status: 503,
    message: 'Vault storage is unavailable.',
  },
  vault_feature_disabled: {
    status: 501,
    message: 'Requested Vault feature is disabled.',
  },

  // Gateway
  capability_call_not_found: {
    status: 404,
    message: 'Capability call not found.',
  },
  capability_call_conflict: {
    status: 409,
    message: 'Capability call conflicts with the stored record.',
  },
  usage_record_failed: {
    status: 500,
    message: 'Usage measurement could not be recorded.',
  },
  security_review_budget_exhausted: {
    status: 429,
    message: 'Security Review daily invocation budget is exhausted.',
  },
  mcp_schema_snapshot_not_found: {
    status: 404,
    message: 'MCP tool schema snapshot not found.',
  },
  mcp_schema_snapshot_conflict: {
    status: 409,
    message: 'MCP tool schema snapshot conflicts with the stored record.',
  },
  approval_preview_unavailable: {
    status: 409,
    message: 'The current MCP definition candidate is unavailable.',
  },
  server_work_unavailable: {
    status: 503,
    message: 'Server work storage is unavailable.',
  },
  worker_raw_output_authority: {
    status: 503,
    message: 'Worker raw output accounting requires recovery.',
  },
  worker_raw_output_budget_exceeded: {
    status: 409,
    message: 'The Worker raw model output budget is exhausted.',
  },
  worker_raw_output_pending: {
    status: 409,
    message: 'Worker inference is still settling.',
  },

  // Configuration root authority
  unconverted_mixed_root: {
    status: 409,
    message:
      'Refusing S2 configuration write: unconverted mixed legacy config/server.jsonc coexists with S2 Boot or SQLite configuration authority.',
  },
  unconverted_root_requires_stopped_conversion: {
    status: 409,
    message:
      'This Data Root comes from an earlier release. This release supports a fresh install only. Nothing was changed. Install a fresh Data Root, or restore only a whole-Server backup made by this release.',
  },

  // Supply
  catalog_conflict: {
    status: 409,
    message: 'Resource catalog revision conflict.',
  },
  // Files
  review_superseded: {
    status: 409,
    message: 'Newer files arrived on this place. Open the newer review; it includes these changes.',
  },
  catalog_not_found: {
    status: 404,
    message: 'Resource catalog entry not found.',
  },
  catalog_forbidden: {
    status: 403,
    message: 'Resource catalog operation is not permitted.',
  },
  resource_retained: {
    status: 409,
    message: 'Skill version is still referenced by retained records.',
  },
  resource_unavailable: {
    status: 503,
    message: 'Skill content is unavailable.',
  },
} as const;

/** Closed union of approved public refusal codes crossing the off-Main storage boundary. */
export type ApprovedStorageRefusalCode = keyof typeof APPROVED_STORAGE_REFUSALS;
