/** Maximum UTF-8 bytes in one request line on the private Pi channel. */
export const PI_CHANNEL_REQUEST_MAX_BYTES = 8 * 1024 * 1024;
/** Maximum UTF-8 bytes of one Turn prompt. */
export const PI_PROMPT_MAX_BYTES = 4 * 1024 * 1024;
/** Maximum serialized assistant content, including thinking and tool parts, in UTF-8 bytes. */
export const PI_RESULT_CONTENT_MAX_BYTES = 16 * 1024 * 1024;
/** Allow worst-case JSON escaping of the final text and space for the frame envelope. */
export const PI_CHANNEL_FRAME_MAX_BYTES = 6 * PI_RESULT_CONTENT_MAX_BYTES + 64 * 1024;
/** Maximum bytes of the encoded session handle. */
export const PI_SESSION_HANDLE_MAX_BYTES = 16 * 1024;

/** Reasons the host can report for a failed Turn. */
export const PI_FAILED_REASONS = [
  'Worker runtime stopped on its own without an OpenKit interrupt request.',
  'pi-final-message-empty',
  'pi-identity-failed',
  'pi-inference-failed',
  'pi-output-malformed',
  'pi-output-too-large',
  'pi-prompt-failed',
  'pi-route-mismatch',
  'pi-setup-failed',
  'pi-terminal-correlation-failed',
] as const;

/** One failure reason in a Turn settlement. */
export type PiFailureReason = (typeof PI_FAILED_REASONS)[number];

/** Only a requested native interrupt can produce this reason. */
export const PI_INTERRUPT_REASON = 'worker-interrupted';

/** Codes in unsuccessful responses to channel requests. */
export const PI_HOST_ERROR_CODES = [
  'invalid_request',
  'invalid_state',
  'identity_failed',
  'setup_failed',
  'busy',
] as const;

/** One request error, distinct from a failed Turn. */
export type HostErrorCode = (typeof PI_HOST_ERROR_CODES)[number];
