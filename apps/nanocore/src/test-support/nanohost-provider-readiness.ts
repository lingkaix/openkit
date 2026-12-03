import type { NanoHostAcceptedProviderReadiness } from '../runtime/nanohost-session-dispatch.js';

/** Stable Epoch for peers that need no predecessor or successor. */
export const TEST_NANOHOST_PHYSICAL_EPOCH = 'hepoch_019af584-8888-7abc-8123-aaaaaaaaaaaa';

/** Facts advertised by the fixture provider over an admitted Native connection. */
export const TEST_NANOHOST_PROVIDER_READINESS = {
  providerGatewayRef: `sha256:${'a'.repeat(64)}`,
  providerWorkspace: 'fixture-workspace',
  providerMappingVersion: 1,
  createPrincipalRef: `sha256:${'b'.repeat(64)}`,
} as const satisfies Omit<NanoHostAcceptedProviderReadiness, 'assertCurrent'>;
