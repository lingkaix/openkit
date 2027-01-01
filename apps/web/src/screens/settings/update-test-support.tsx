import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi } from 'vitest';
import { CoreClientProvider } from '../../app/core-client';
import { renderForm as render } from '../../test/form-check';
import { AppUpdateScreen } from './AppUpdateScreen';

export const COMMIT = 'a'.repeat(40);
export const DIGEST = `sha256:${'b'.repeat(64)}`;
export const REQUEST_ID = '11111111-1111-4111-8111-111111111111';
export const TIMESTAMP = '2026-09-10T00:00:00.000Z';

export const DIAGNOSTICS = {
  readiness: {
    serviceAvailability: 'available',
    productWork: 'blocked',
    update: { state: 'configured', qualification: 'prepare-required' },
    maintenanceSafety: { state: 'busy' },
    executionHost: { state: 'ready', observationAgeMs: 500 },
  },
};
export const PREPARED = {
  helperSha256: 'c'.repeat(64),
  preparedHelperSha256: 'c'.repeat(64),
  approvalSummary: {
    targetRelease: { appDigest: DIGEST, sourceCommit: COMMIT, tag: 'v0.1.0' },
    expectedCurrentImageId: DIGEST,
    observedCurrentImageId: DIGEST,
    interruptionScope: 'NanoCore, Web and active client connections are interrupted.',
    safetyEvidence: {
      deploymentBindings: true as const,
      preflight: {
        state: 'idle' as const,
        observedAt: TIMESTAMP,
        workspaceCount: 2,
        counts: {
          runningTurns: 0,
          pendingTurns: 0,
          queuedAdmissions: 0,
          openAttempts: 0,
          closingAttempts: 0,
          inFlightCommands: 0,
        },
      },
    },
    recoveryLimitations: ['No automatic rollback across data migrations.'],
  },
  expectedCurrentImageId: DIGEST,
  preparedAt: TIMESTAMP,
  requestId: REQUEST_ID,
  source: {
    appDigest: DIGEST,
    sourceCommit: COMMIT,
    tag: 'v0.1.0',
  },
  stage: 'prepared' as const,
};

export const STARTED = {
  ...PREPARED,
  candidateBoot: null,
  candidateImageId: null,
  completedAt: null,
  error: null,
  jobId: 'job_app-update.service',
  outcome: 'running' as const,
  predicates: null,
  previousAppRestored: null,
  previousBoot: null,
  previousImageId: null,
  stage: 'launching' as const,
  startedAt: TIMESTAMP,
};

export const SUCCEEDED = {
  ...STARTED,
  candidateBoot: {
    acceptingProductWork: true,
    blockingReasons: [] as string[],
    bootId: `boot_${REQUEST_ID}`,
    imageId: DIGEST,
    sourceCommit: COMMIT,
  },
  candidateImageId: DIGEST,
  completedAt: TIMESTAMP,
  jobId: 'job_app-update.service',
  outcome: 'succeeded' as const,
  predicates: {
    acceptingProductWork: true,
    helperReachable: true,
    imageMatch: true,
    nanohostReady: null,
    newBoot: true,
    noBlockingReadiness: true,
    retainedAuthRead: true,
    sourceMatch: true,
    webAssets: null,
  },
  previousAppRestored: false,
  previousImageId: DIGEST,
  stage: 'succeeded' as const,
};

export function makeClient(
  app: Partial<CoreClient['app'] & CoreClient['operations']> = {}
): CoreClient {
  return {
    app: { ...app },
    operations: {
      'credential.list': vi.fn().mockResolvedValue({ items: [], canManageServerCredentials: true }),
      'diagnostics.app': vi.fn().mockResolvedValue(DIAGNOSTICS),
      ...app,
      'app-update.prepare': vi.fn().mockResolvedValue(PREPARED),
      'app-update.start': vi.fn().mockResolvedValue(STARTED),
      'app-update.status': vi.fn().mockResolvedValue(STARTED),
      ...app,
    },
  } as unknown as CoreClient;
}

export function renderScreen(
  client: CoreClient,
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 5_000 } } })
) {
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <AppUpdateScreen />
        </CoreClientProvider>
      </QueryClientProvider>
    ),
  };
}
