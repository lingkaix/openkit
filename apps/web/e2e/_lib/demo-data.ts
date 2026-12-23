import { randomUUID } from 'node:crypto';

/** Demo Workspace and Thread that a local browser stack creates through a running Core. */
export interface LocalDemoSetup {
  /** Shared Workspace created for the browser cases. */
  workspaceId: string;
  /** Display name of that Workspace. */
  workspaceName: string;
  /** Personal Workspace that local boot already admitted. */
  personalWorkspaceId: string;
  /** Workspace-visible Thread in the Demo Workspace. */
  threadId: string;
}

const DEMO_WORKSPACE_NAME = 'Demo Workspace';

/**
 * Creates the Demo Workspace and one Thread through public operations of a running local Core.
 *
 * Local boot already admits the personal Workspace. This call adds the shared Workspace that
 * browser cases select, and it reuses that Workspace when a restart finds it already present.
 *
 * @param coreUrl HTTP base URL of the running local Core.
 * @returns Identifiers that the browser cases use.
 */
export async function setupLocalDemo(
  coreUrl: string,
  headers: Record<string, string> = {}
): Promise<LocalDemoSetup> {
  const listed = await postOperation(coreUrl, 'workspace.list', {}, headers);
  const items = listed.items as Array<{
    workspace?: { id?: string; name?: string; kind?: string };
  }>;
  const personal = items.find((item) => item.workspace?.kind === 'personal')?.workspace;
  if (!personal?.id) throw new Error('The running Core admitted no personal Workspace.');

  const existing = items.find((item) => item.workspace?.name === DEMO_WORKSPACE_NAME)?.workspace;
  const workspaceId =
    existing?.id ??
    (
      (await postOperation(
        coreUrl,
        'workspace.create',
        {
          name: DEMO_WORKSPACE_NAME,
          requestId: randomUUID(),
        },
        headers
      )) as { id: string }
    ).id;

  const threads = (await postOperation(coreUrl, 'thread.list', { workspaceId }, headers)) as {
    items?: Array<{ id?: string; name?: string }>;
  };
  const existingThread = threads.items?.find((thread) => thread.name === 'Demo Thread');
  const threadId =
    existingThread?.id ??
    (
      (await postOperation(
        coreUrl,
        'thread.create',
        {
          workspaceId,
          name: 'Demo Thread',
          visibility: 'workspace',
          requestId: randomUUID(),
        },
        headers
      )) as { id: string }
    ).id;

  return {
    workspaceId,
    workspaceName: DEMO_WORKSPACE_NAME,
    personalWorkspaceId: personal.id,
    threadId,
  };
}

/** Posts one public Core operation and returns the JSON body. */
async function postOperation(
  coreUrl: string,
  operation: string,
  input: Record<string, unknown>,
  headers: Record<string, string> = {}
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const requestId =
      typeof input.requestId === 'string' && input.requestId.length > 0
        ? input.requestId
        : randomUUID();
    const response = await fetch(`${coreUrl}/api/app/operations/${operation}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-openkit-request-id': requestId,
        ...headers,
      },
      body: JSON.stringify(input),
    });
    const body = (await response.json()) as Record<string, unknown>;
    if (response.ok) return body;
    const retryable =
      response.status === 409 &&
      body.code === 'workspace_frozen' &&
      typeof body.details === 'object' &&
      body.details !== null &&
      'retryable' in body.details &&
      (body.details as { retryable?: unknown }).retryable === true;
    if (!retryable || Date.now() >= deadline) {
      throw new Error(
        `Public ${operation} returned HTTP ${response.status}: ${JSON.stringify(body)}`
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}
