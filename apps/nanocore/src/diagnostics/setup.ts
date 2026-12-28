import { isDeepStrictEqual } from 'node:util';
import type { SetupDiagnosticsResponse } from '@openkit/app-api-schemas';
import type { GatewayConfig, ModelPresetsConfig } from '@openkit/config-schema';
import type { AgentManifest } from '../agents/manifest.js';
import { type AgentReadinessStatus, computeReadiness } from '../agents/readiness.js';
import {
  type AgentSetupResolverDependencies,
  resolveAgentSetup,
} from '../agents/setup-resolver.js';
import type { CoreMode } from '../config/mode.js';
import type { OpenKitConfig } from '../config/openkit-config.js';
import type { resolveLogicalModelCatalog } from '../llm/logical-models.js';
import type { ProviderCredentialConfigured, ProviderRegistry } from '../providers/registry.js';
import type { ReleaseWorkerImageResolution } from './release-worker-image.js';

type SetupDiagnosticsAgentStatus =
  SetupDiagnosticsResponse['agents'][number]['readiness']['status'];
type SetupDiagnosticsSecretMarker = SetupDiagnosticsResponse['providers'][number]['secret'];
type SetupDiagnosticsServerConfig = SetupDiagnosticsResponse['server']['config'];
type SetupDiagnosticsAgent = SetupDiagnosticsResponse['agents'][number];

type SelectionNotice = { code: string; message: string };
const imageNotices = new WeakMap<AgentManifest, SelectionNotice>();

/** A notice belongs to this admitted manifest, not to future Agents with the same id. */
export function reportWorkerImageNotice(agent: AgentManifest, notice: SelectionNotice) {
  imageNotices.set(agent, notice);
}

/** Pull policy does not select an image. A build is identified by all of its inputs. */
function selectedImage(agent: AgentManifest) {
  const image = agent.runtime.image;
  return image.kind === 'reference' ? image.ref : image;
}

/** Only consecutive installed snapshots of this Core can share a notice. */
export function carryWorkerImageNotices(previous: AgentManifest[], next: AgentManifest[]): void {
  if (previous === next) return;
  const byId = new Map(next.map((agent) => [agent.id, agent]));
  for (const agent of previous) {
    const notice = imageNotices.get(agent);
    const live = byId.get(agent.id);
    if (!notice || live === agent) continue;
    imageNotices.delete(agent);
    if (live && isDeepStrictEqual(selectedImage(agent), selectedImage(live))) {
      imageNotices.set(live, notice);
    }
  }
}

/**
 * Input for creating setup diagnostics.
 */
interface CreateSetupDiagnosticsInput {
  /** Data root used by the app, when known. */
  dataRoot: string | null;
  /** Current NanoCore mode. */
  mode: CoreMode;
  /** Loaded OpenKit server config. */
  openKitConfig: OpenKitConfig;
  /** Current Gateway logical model catalog. */
  gatewayConfig: GatewayConfig;
  /** Current authored default model presets, or null when absent. */
  modelPresets?: ModelPresetsConfig | null | undefined;
  /** Provider registry. */
  providerRegistry: ProviderRegistry;
  /** Current API-key presence without resolving Vault material. */
  providerCredentialConfigured?: ProviderCredentialConfigured | undefined;
  /** Current network-free subscription supply from its existing live owner. */
  subscriptionAccounts?: Parameters<typeof resolveLogicalModelCatalog>[2];
  /** Installed setup features from the current backend, not grant or provider readiness. */
  supportedRequiredFeatures?: readonly string[];
  /** Startup Worker image fact read once from release-identity.json. */
  releaseWorkerImage: ReleaseWorkerImageResolution;
  /** Agent manifests available for setup and readiness checks. */
  agentManifests: AgentManifest[];
  /** Runtime config reload status. */
  runtimeConfig: SetupDiagnosticsResponse['runtimeConfig'];
}

/**
 * Creates a redacted setup diagnostics snapshot.
 *
 * @param input Setup diagnostics input.
 * @returns Redacted setup diagnostics snapshot.
 */
export function createSetupDiagnostics(
  input: CreateSetupDiagnosticsInput
): SetupDiagnosticsResponse {
  const setupDependencies = {
    ...(input.supportedRequiredFeatures
      ? { supportedRequiredFeatures: input.supportedRequiredFeatures }
      : {}),
    releaseWorkerImage: input.releaseWorkerImage,
    gatewayConfig: input.gatewayConfig,
    modelPresets: input.modelPresets ?? null,
    providerRegistry: input.providerRegistry,
    providerCredentialConfigured: input.providerCredentialConfigured,
    subscriptionAccounts: input.subscriptionAccounts,
  };
  return {
    service: 'nanocore',
    server: {
      dataRoot: input.dataRoot ? 'configured' : null,
      mode: input.mode,
      config: summarizeServerConfig(input.openKitConfig),
    },
    providers: input.providerRegistry.list().map((provider) => ({
      defaultModel: provider.defaultModel ?? null,
      displayName: provider.displayName,
      id: provider.id,
      kind: provider.kind,
      role: 'available',
      secret: providerSecretMarker(provider),
      vendor: typeof provider.vendor === 'string' ? provider.vendor : provider.kind,
    })),
    agents: input.agentManifests.map((manifest) =>
      summarizeAgentSetup(manifest, setupDependencies)
    ),
    runtimeConfig: input.runtimeConfig,
  };
}

/**
 * Summarizes server config without exposing raw secret-bearing values.
 *
 * @param config OpenKit server config.
 * @returns Redacted server config summary.
 */
function summarizeServerConfig(config: OpenKitConfig): SetupDiagnosticsServerConfig {
  return {
    defaultAgentId: config.defaults?.defaultAgentId ?? null,
    schemaVersion: config.schemaVersion ?? null,
  };
}

/**
 * Creates a redacted marker for a provider credential.
 *
 * @param provider Provider profile to inspect.
 * @returns Secret marker.
 */
function providerSecretMarker(
  provider: ReturnType<ProviderRegistry['list']>[number]
): SetupDiagnosticsSecretMarker {
  const secretRef = provider.secretRef;

  return {
    configured: Boolean(secretRef),
    marker: secretRef ? 'secret-ref' : 'none',
    ref: secretRef ?? null,
  };
}

/**
 * Summarizes one agent setup.
 *
 * @param manifest Agent manifest.
 * @param dependencies Current configuration and live Gateway supply owners.
 * @returns Agent setup diagnostics summary.
 */
function summarizeAgentSetup(
  manifest: AgentManifest,
  dependencies: AgentSetupResolverDependencies
): SetupDiagnosticsAgent {
  const readiness = computeReadiness(manifest);
  const setupResult = resolveAgentSetup(manifest, dependencies);
  const notice = imageNotices.get(manifest);
  // A declared disabled Agent stays disabled. Missing supply is not that state.
  const declaredDisabled = readiness.status === 'disabled';
  const setupStatus = declaredDisabled
    ? 'disabled'
    : setupResult.diagnostics.length > 0
      ? 'blocked'
      : 'ready';
  const readinessStatus = declaredDisabled
    ? 'disabled'
    : setupStatus === 'blocked'
      ? 'blocked'
      : normalizeReadinessStatus(readiness.status);
  const readinessReasons = [
    ...readiness.reasons,
    ...(setupStatus === 'blocked'
      ? setupResult.diagnostics.map((diagnostic) => diagnostic.message)
      : []),
  ];

  return {
    displayName: manifest.displayName,
    id: manifest.id,
    readiness: {
      reasons: readinessReasons,
      status: readinessStatus,
    },
    setup: {
      deploymentMode: null,
      diagnostics: notice
        ? [...setupResult.diagnostics, { ...notice, agentId: manifest.id, severity: 'info' }]
        : setupResult.diagnostics,
      logicalModelId: setupResult.setup?.logicalModels.preferredLogicalModelId ?? null,
      status: setupStatus,
    },
  };
}

/**
 * Maps internal readiness statuses onto the setup diagnostics status set.
 *
 * @param status Internal readiness status.
 * @returns Setup diagnostics readiness status.
 */
function normalizeReadinessStatus(status: AgentReadinessStatus): SetupDiagnosticsAgentStatus {
  return status === 'unknown' ? 'degraded' : status;
}
