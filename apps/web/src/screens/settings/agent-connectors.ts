import { applyEdits, getNodeValue, modify, type ParseError, parseTree } from 'jsonc-parser';
import { findDuplicateJsoncKeys } from './jsonc-keys';

/** Required feature flag proving an administrator explicitly confirmed an Agent's connector list. */
export const AGENT_CONNECTORS_FEATURE = 'openkit.agent-connectors.v1';

const AGENT_CONNECTOR_CONTROL_KEYS = new Set(['connectors', 'requiredFeatures']);

/** Non-destructive view of an Agent JSONC document's connector selection state. */
export interface ParsedAgentConnectors {
  readonly parseable: boolean;
  readonly duplicateKeys: readonly string[];
  readonly agentId: string | null;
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
  const root = parseTree(content, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });
  const doc =
    errors.length === 0 && root && root.type === 'object' ? asRecord(getNodeValue(root)) : null;
  if (!doc || !root) {
    return {
      parseable: false,
      duplicateKeys: [],
      agentId: null,
      agentLabel: null,
      hasConnectorsField: false,
      connectors: [],
      requiredFeatures: [],
      confirmed: false,
      unmarked: false,
    };
  }
  const displayName = typeof doc.displayName === 'string' && doc.displayName.trim();
  const id = typeof doc.id === 'string' && doc.id.trim() ? doc.id.trim() : null;
  const duplicateKeys = findDuplicateJsoncKeys(root, AGENT_CONNECTOR_CONTROL_KEYS);
  if (duplicateKeys.length > 0) {
    return {
      parseable: true,
      duplicateKeys,
      agentId: id,
      agentLabel: displayName || id || null,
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
  return {
    parseable: true,
    duplicateKeys: [],
    agentId: id,
    agentLabel: displayName || id || null,
    hasConnectorsField,
    connectors,
    requiredFeatures,
    confirmed,
    unmarked: hasConnectorsField && !confirmed,
  };
}

/**
 * Updates `connectors` directly in the Agent JSONC draft while clearing
 * `openkit.agent-connectors.v1` so the visible switches and draft text never drift apart
 * and any edited connector selection requires explicit confirmation before saving.
 */
export function editAgentConnectorsInDraft(
  content: string,
  selectedIds: readonly string[]
): string | null {
  const parsed = parseAgentConnectorSelection(content);
  if (!parsed.parseable || parsed.duplicateKeys.length > 0) return null;
  const distinctSelected = distinctStrings(selectedIds);
  const remainingFeatures = parsed.requiredFeatures.filter(
    (feature) => feature !== AGENT_CONNECTORS_FEATURE
  );
  const formattingOptions = { tabSize: 2, insertSpaces: true };
  let updated = content;
  const connectorsEdits = modify(updated, ['connectors'], distinctSelected, {
    formattingOptions,
  });
  updated = applyEdits(updated, connectorsEdits);
  if (parsed.requiredFeatures.includes(AGENT_CONNECTORS_FEATURE)) {
    const featuresEdits = modify(
      updated,
      ['requiredFeatures'],
      remainingFeatures.length > 0 ? remainingFeatures : undefined,
      { formattingOptions }
    );
    updated = applyEdits(updated, featuresEdits);
  }

  const verified = parseAgentConnectorSelection(updated);
  if (
    !verified.parseable ||
    verified.duplicateKeys.length > 0 ||
    verified.confirmed ||
    verified.connectors.length !== distinctSelected.length ||
    verified.connectors.some((entry, index) => entry !== distinctSelected[index])
  ) {
    return null;
  }
  return updated;
}

/**
 * Writes the explicitly confirmed connector list (including `[]`) together with
 * `openkit.agent-connectors.v1` in `requiredFeatures`, preserving existing JSONC comments.
 * Refuses ambiguous documents with duplicate decoded `connectors` or `requiredFeatures` keys
 * before modifying the draft, and verifies the resulting document round-trips to the exact list.
 */
export function applyConfirmedAgentConnectors(
  content: string,
  selectedIds: readonly string[]
): string | null {
  const parsed = parseAgentConnectorSelection(content);
  if (!parsed.parseable || parsed.duplicateKeys.length > 0) return null;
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

  // Confirm the edited JSONC decodes cleanly without duplicates and matches the exact confirmed list.
  const verified = parseAgentConnectorSelection(updated);
  if (
    !verified.parseable ||
    verified.duplicateKeys.length > 0 ||
    !verified.confirmed ||
    verified.connectors.length !== distinctSelected.length ||
    verified.connectors.some((entry, index) => entry !== distinctSelected[index])
  ) {
    return null;
  }
  return updated;
}
