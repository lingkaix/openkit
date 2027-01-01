import { ApiCallError, parseJsonResponse } from '@openkit/core-client';
import { ApiErrorSchema } from '@openkit/protocol';

/** Exercise the client's error envelope parser, including the distinction from local errors. */
export async function coreFailure(
  status: number,
  code: string,
  message: string,
  details?: unknown
) {
  const response = Response.json({ protocolVersion: '1', code, message, details }, { status });
  try {
    await parseJsonResponse(response, ApiErrorSchema);
  } catch (error) {
    if (error instanceof ApiCallError) return error;
    throw error;
  }
  throw new Error('Expected an unsuccessful response.');
}
