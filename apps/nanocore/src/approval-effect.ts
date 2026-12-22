import type { ApprovalEffectPreview } from '@openkit/app-api-schemas';
import { canonicalJsonText } from '@openkit/protocol';
import { boundedJsonText } from './bounded-read-text.js';
import type { GateRecord } from './runtime/gate.js';

const DETAIL_BYTES = 524_288;
const unavailable = (reason: string): ApprovalEffectPreview => ({ status: 'unavailable', reason });

/**
 * Operations whose request does not hold everything that an approval does. Their owner shows the
 * rest; the captured intent alone would mislead the person who decides.
 */
const SHOWN_BY_OWNER: Readonly<Record<string, string>> = {
  'channel.publish': 'The exact publication body is not available here.',
  'memory.forget': 'The Memory that would be forgotten is not available here.',
};

/**
 * Shows a person the complete effect of one approval: the captured command or call, and no
 * configuration, credential or runtime context. A shortened effect is never shown as the whole.
 */
export function approvalEffect(gate: GateRecord): ApprovalEffectPreview {
  const { governedIntent, serverId, toolName, argumentsDigest, canonicalArgumentsJson } = gate;
  const operation = governedIntent?.operation;
  const elsewhere = typeof operation === 'string' ? SHOWN_BY_OWNER[operation] : undefined;
  if (elsewhere) return unavailable(elsewhere);
  const effect = serverId
    ? canonicalArgumentsJson && {
        serverId,
        toolName,
        argumentsDigest,
        arguments: JSON.parse(canonicalArgumentsJson) as unknown,
      }
    : governedIntent;
  if (!effect) return unavailable('The request holds no complete effect.');
  const detail = canonicalJsonText(effect);
  if (Buffer.byteLength(detail) > DETAIL_BYTES)
    return unavailable('The complete effect exceeds the limit of this view.');
  const title = boundedJsonText(gate.title ?? 'Approval requested', 512);
  const description = boundedJsonText(gate.description ?? 'Inspect the complete effect.', 1024);
  return { status: 'available', summary: `${title}\n${description}`, detail };
}
