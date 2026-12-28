import type { OperationOutput } from '@openkit/app-api-schemas';
import { applyEdits, modify, type ParseError, parse } from 'jsonc-parser';

/** Required feature flag proving an administrator explicitly confirmed an Agent's connector list. */
export const AGENT_CONNECTORS_FEATURE = 'openkit.agent-connectors.v1';

export type ServerConnectorListEntry =
  OperationOutput<'administration.connector-list'>['entries'][number];

/** Non-destructive view of an Agent JSONC document's connector selection state. */
export interface ParsedAgentConnectors {
  readonly parseable: boolean;
  readonly agentLabel: string | null;
  readonly hasConnectorsField: boolean;
  readonly connectors: readonly string[];
  readonly requiredFeatures: readonly string[];
  readonly confirmed: boolean;
  readonly unmarked: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function distinctStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** Reads `connectors` and `requiredFeatures` from Agent JSONC without mutating source text. */
export function parseAgentConnectorSelection(content: string): ParsedAgentConnectors {
  const errors: ParseError[] = [];
  const raw: unknown = parse(content, errors, { allowTrailingComma: true });
  const doc = errors.length === 0 ? asRecord(raw) : null;
  if (!doc) {
    return {
      parseable: false,
      agentLabel: null,
      hasConnectorsField: false,
      connectors: [],
      requiredFeatures: [],
      confirmed: false,
      unmarked: false,
    };
  }
  const hasConnectorsField = Object.hasOwn(doc, 'connectors');
  const connectors = distinctStrings(doc.connectors);
  const requiredFeatures = distinctStrings(doc.requiredFeatures);
  const confirmed = requiredFeatures.includes(AGENT_CONNECTORS_FEATURE);
  const displayName = typeof doc.displayName === 'string' && doc.displayName.trim();
  const id = typeof doc.id === 'string' && doc.id.trim();
  return {
    parseable: true,
    agentLabel: displayName || id || null,
    hasConnectorsField,
    connectors,
    requiredFeatures,
    confirmed,
    unmarked: hasConnectorsField && !confirmed,
  };
}

/**
 * Writes the explicitly confirmed connector list (including `[]`) together with
 * `openkit.agent-connectors.v1` in `requiredFeatures`, preserving existing JSONC comments.
 */
export function applyConfirmedAgentConnectors(
  content: string,
  selectedIds: readonly string[]
): string | null {
  const parsed = parseAgentConnectorSelection(content);
  if (!parsed.parseable) return null;
  const distinctSelected = distinctStrings(selectedIds);
  const nextFeatures = parsed.requiredFeatures.includes(AGENT_CONNECTORS_FEATURE)
    ? [...parsed.requiredFeatures]
    : [...parsed.requiredFeatures, AGENT_CONNECTORS_FEATURE];
  const formattingOptions = { tabSize: 2, insertSpaces: true };
  let updated = content;
  const connectorsEdits = modify(updated, ['connectors'], distinctSelected, {
    formattingOptions,
  });
  updated = applyEdits(updated, connectorsEdits);
  const featuresEdits = modify(updated, ['requiredFeatures'], nextFeatures, {
    formattingOptions,
  });
  updated = applyEdits(updated, featuresEdits);
  return updated;
}

/** True when a Server catalog entry is active and explicitly enabled for Workers. */
export function isConnectorAvailableForWorkers(entry: ServerConnectorListEntry): boolean {
  if (entry.removed || !entry.binding?.enabled) return false;
  const connection = entry.binding.connection;
  return (
    'kind' in connection &&
    connection.kind === 'http-openapi' &&
    connection.audiences.workers === true
  );
}
