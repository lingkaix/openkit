import {
  GitFailureExplanationSchema,
  ProductTurnSchema,
  type TurnErrorPresentation,
  TurnErrorPresentationSchema,
} from '@openkit/protocol';

type ErrorClass = TurnErrorPresentation['class'];
/** Closed meanings of currently recognized product codes; unknown and ambiguous codes stay neutral. */
export const TURN_ERROR_CODE_CLASSES: Readonly<Record<string, ErrorClass>> = Object.freeze({
  tests_failed: 'work',
  test_failed: 'work',
  command_failed: 'work',
  work_failed: 'work',
  turn_cancelled: 'work',
  turn_interrupted: 'work',
  worker_deadline_exceeded: 'work',
  worker_governance_turn_cancelled: 'work',
  internal_agent_aborted: 'work',
  server_stopped: 'system',
  provider_call_aborted: 'work',
  internal_agent_model_turns_limit: 'work',
  internal_agent_tool_calls_limit: 'work',
  internal_agent_deadline_limit: 'work',
  gateway_request_context_exceeded: 'work',
  gateway_provider_rate_limited: 'system',
  gateway_provider_unavailable: 'system',
  gateway_invalid_model_output: 'system',
  worker_inference_provider_unavailable: 'needs-you',
  gateway_provider_authentication_failed: 'needs-you',
  gateway_provider_quota_exhausted: 'needs-you',
  gateway_provider_refused: 'needs-you',
  provider_call_failed: 'system',
  chat_provider_failed: 'system',
  internal_inference_failed: 'system',
  internal_gateway_call_failed: 'system',
  provider_response_invalid: 'system',
  provider_stream_failed: 'system',
  provider_stream_truncated: 'system',
  gateway_stream_failed: 'system',
  worker_inference_stream_failed: 'system',
  worker_preparation_failed: 'system',
  worker_image_unavailable: 'system',
  worker_storage_unavailable: 'system',
  worker_package_snapshot_failed: 'system',
  worker_host_lost: 'system',
  worker_host_restarted: 'system',
  core_restarted_before_launch: 'system',
  sandbox_create_mismatch: 'system',
  worker_answer_unavailable: 'system',
  workspace_collection_failed: 'system',
  workspace_publication_failed: 'system',
  task_admission_failed: 'system',
  git_fetch_failed: 'system',
  git_fetch_tls_failed: 'system',
  git_fetch_transport_failed: 'system',
  internal_agent_summary_invalid: 'system',
  internal_agent_context_unavailable: 'system',
  internal_agent_empty_answer: 'system',
  knowledge_manager_timeout: 'system',
  knowledge_maintenance_unavailable: 'system',
  memory_maintenance_unavailable: 'system',
  agent_not_configured: 'needs-you',
  agent_not_found: 'needs-you',
  agent_not_ready: 'needs-you',
  worker_environment_not_prepared: 'needs-you',
  worker_image_mismatch: 'needs-you',
  worker_files_contain_secret: 'needs-you',
  'worker-secret-unavailable': 'needs-you',
  workspace_access_denied: 'needs-you',
  policy_denied: 'needs-you',
  policy_requires_approval: 'needs-you',
  policy_requires_escalation: 'needs-you',
  credential_binding_unavailable: 'needs-you',
  unsupported_gateway_feature: 'needs-you',
  gateway_logical_model_unavailable: 'needs-you',
  git_fetch_http_refused: 'needs-you',
  internal_agent_context_exceeded: 'needs-you',
  internal_agent_context_deadline: 'needs-you',
  delivery_unknown: 'unknown-outcome',
  outcome_unknown: 'unknown-outcome',
  worker_outcome_unknown: 'unknown-outcome',
  recovery_required: 'unknown-outcome',
  core_restarted: 'unknown-outcome',
  workspace_recovered: 'unknown-outcome',
  worker_governance_restart_recovery: 'unknown-outcome',
  worker_governance_turn_failed: 'unclassified',
  goal_coordinator_failed: 'unclassified',
  knowledge_query_failed: 'unclassified',
  knowledge_manager_failed: 'unclassified',
  knowledge_maintenance_failed: 'unclassified',
});

/** Only the two direct image preparation outcomes have image-specific advice. */
export const imagePreparationInterrupted = {
  code: 'recovery_required',
  message:
    'The Host could not finish preparing the Worker image. The Worker environment was not changed. Check that the Host is connected, then start the preparation again.',
} as const;

export const imagePreparationFailed = {
  code: 'worker_preparation_failed',
  message:
    'The Host could not finish preparing the Worker image. The Worker environment was not changed. Check that the Host is connected and that the image settings are right, then start the preparation again.',
} as const;

const summaries: Record<ErrorClass, string> = {
  work: 'This run stopped before finishing its work. Inspect the recorded result.',
  system: 'OpenKit could not finish this run because a system operation failed.',
  'needs-you': 'Current access or setup needs your attention. Inspect the recorded reason.',
  'unknown-outcome':
    'OpenKit could not confirm this run’s outcome. Inspect recorded effects before starting new work.',
  unclassified: 'This run ended with an error.',
};

/** A fixed reason safe for every reader of a Turn. Never interpret a provider or harness message. */
export function providerProblem(code: string | null | undefined) {
  switch (code) {
    case 'gateway_request_context_exceeded':
      return {
        code,
        message:
          "Request exceeds OpenKit's estimated model context capacity. Reduce input or retrieve a smaller excerpt.",
      };
    case 'gateway_provider_rate_limited':
      return {
        code,
        message:
          'The model provider refused the request because of too many requests. Try again later or choose another model.',
      };
    case 'gateway_provider_authentication_failed':
    case 'gateway_provider_quota_exhausted':
    case 'gateway_provider_refused':
      return {
        code,
        message:
          'The model provider refused the request. Choose another model, or ask an administrator to check Models and providers.',
      };
    case 'gateway_invalid_model_output':
      return {
        code,
        message:
          'The model returned an answer that OpenKit could not use. Starting the Task again may help.',
      };
    case 'worker_inference_provider_unavailable':
      return {
        code,
        message:
          'This model no longer has a usable provider. Choose another model, or ask an administrator to check Models and providers.',
      };
    case 'gateway_provider_unavailable':
      return {
        code,
        message:
          'The model provider could not complete the request. Try again later or choose another model.',
      };
    default:
      return null;
  }
}

/** Descriptive projection only. The authorized source owner supplies actions; classification never grants retry. */
export function projectTurnErrorPresentation(
  error: { readonly code: string | null; readonly message: string; readonly explanation?: unknown },
  ownerActions: TurnErrorPresentation['actions'] = []
): TurnErrorPresentation {
  let classification =
    error.code !== null && Object.hasOwn(TURN_ERROR_CODE_CLASSES, error.code)
      ? TURN_ERROR_CODE_CLASSES[error.code]!
      : 'unclassified';
  // Only the original typed observation refines an error without a class of its own.
  // An unknown effect outcome always keeps precedence over a failure origin.
  if (classification === 'unclassified') {
    const observation = GitFailureExplanationSchema.safeParse(error.explanation);
    if (observation.success) classification = TURN_ERROR_CODE_CLASSES[observation.data.code]!;
  }
  // Keep the generic warning for every other uncertain outcome. Never echo arbitrary diagnostics.
  const preparation = [imagePreparationInterrupted, imagePreparationFailed].find(
    (known) => error.code === known.code && error.message === known.message
  );
  return TurnErrorPresentationSchema.parse({
    class: classification,
    summary:
      preparation?.message ?? providerProblem(error.code)?.message ?? summaries[classification],
    actions: classification === 'unclassified' ? [] : ownerActions,
  });
}

/** Exact read action returned only by an already admitted Workspace Turn surface. */
export function turnErrorInspectAction(input: {
  workspaceId: string;
  threadId: string;
  turnId: string;
}): TurnErrorPresentation['actions'] {
  return [{ kind: 'inspect', owner: 'turn', operation: 'turn.read', input }];
}

/** Projects only after the caller admits this exact Turn; retained code, message and bytes stay with their original owner. */
export function projectProductTurn(value: unknown) {
  // A retained additive annotation is never a server-authored classification.
  if (
    value &&
    typeof value === 'object' &&
    'error' in value &&
    value.error &&
    typeof value.error === 'object'
  ) {
    const { presentation: _annotation, ...error } = value.error as Record<string, unknown>;
    value = { ...value, error };
  }
  const turn = ProductTurnSchema.parse(value);
  if (!turn.error) return turn;
  return {
    ...turn,
    error: {
      ...turn.error,
      presentation: projectTurnErrorPresentation(
        turn.error,
        turn.owner.kind === 'workspace'
          ? turnErrorInspectAction({
              workspaceId: turn.owner.workspaceId,
              threadId: turn.threadId,
              turnId: turn.id,
            })
          : []
      ),
    },
  };
}
