import { accountStorageSlot, defineAccountState } from '../../account/generation';

/**
 * Cross-tab deduplication for Turn outcome toasts (#644).
 * Ensures one Turn outcome toasts at most once across all open tabs of the same origin.
 */

const STORAGE_KEY = accountStorageSlot('openkit-turn-outcome-claimed-v1');
const CHANNEL_NAME = 'openkit-turn-outcome-toasts';
const MAX_CLAIMS = 200;

const claims = defineAccountState((signal) => {
  const keys = new Set<string>();
  const channel = openChannel(keys);
  signal.addEventListener('abort', () => channel?.close());
  return { keys, channel };
});

function openChannel(inMemoryClaims: Set<string>): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  try {
    const channel = new BroadcastChannel(CHANNEL_NAME);
    channel.addEventListener('message', (event: MessageEvent) => {
      const data = event.data as { type?: unknown; key?: unknown } | null;
      if (data?.type === 'claim' && typeof data.key === 'string') {
        inMemoryClaims.add(data.key);
      }
    });
    return channel;
  } catch {
    return null;
  }
}

function readStoredClaims(): string[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === 'string')
      : [];
  } catch {
    return [];
  }
}

function writeStoredClaims(keys: readonly string[]): void {
  try {
    const bounded = keys.length > MAX_CLAIMS ? keys.slice(keys.length - MAX_CLAIMS) : keys;
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(bounded));
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

/**
 * Attempts to claim one Turn outcome toast key for this tab.
 * Returns `true` if this tab is the first to claim it, `false` if already claimed in this or another tab.
 */
export function claimCrossTabToast(key: string): boolean {
  const { keys: inMemoryClaims, channel: bc } = claims();
  if (inMemoryClaims.has(key)) return false;

  const stored = readStoredClaims();
  if (stored.includes(key)) {
    inMemoryClaims.add(key);
    return false;
  }

  inMemoryClaims.add(key);
  writeStoredClaims([...stored, key]);
  try {
    bc?.postMessage({ type: 'claim', key });
  } catch {
    // Ignore closed channel errors.
  }
  return true;
}

/** Clears cross-tab claims when a session resets or in unit tests. */
export function clearCrossTabToastClaims(): void {
  claims().keys.clear();
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage unavailability.
  }
}
