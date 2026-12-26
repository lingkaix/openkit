/**
 * How long nothing may be heard of a Host before an administrator can fence it.
 *
 * A Host that Core refuses for its release ends, and its service starts it again after a pause that grows
 * to minutes. This time is longer than that pause with the start and the stop of the Host
 * (`apps/nanohost/deploy/openkit-nanohost.service`), so such a Host is heard in it.
 */
export const HOST_SILENCE_MS = 10 * 60_000;

/**
 * What this process heard of its Hosts, by the Token that they used. The storage keeps only the calls that
 * it accepted. A Host whose Token expired, or was replaced, still runs with everything that is on it.
 */
export interface NanoHostCalls {
  /** Counts a call with this Token, whatever Core answers. A call after its withdrawal is not given here. */
  record(tokenId: string): void;
  /** Counts everything that comes over this connection as heard from the Host with this Token. */
  bind(connection: object, tokenId: string): void;
  /** Something came over a connection. */
  heard(connection: object): void;
  /** When this process last heard of one of these Tokens, and whether that is too recent. */
  of(tokenIds: readonly string[]): { readonly lastAt: string | null; readonly isRecent: boolean };
  /** Whether this process listens long enough to say that a Host is silent. */
  readonly hasListened: () => boolean;
}

/** Counts with timers and not with the clock, which an operator can change. */
export function createNanoHostCalls(): NanoHostCalls {
  let hasListened = false;
  setTimeout(() => {
    hasListened = true;
  }, HOST_SILENCE_MS).unref();
  const calls = new Map<
    string,
    { at: string; isRecent: boolean; readonly silence: NodeJS.Timeout }
  >();
  const tokens = new WeakMap<object, string>();
  const record = (tokenId: string): void => {
    const at = new Date().toISOString();
    const known = calls.get(tokenId);
    if (known) {
      Object.assign(known, { at, isRecent: true });
      known.silence.refresh();
      return;
    }
    const silence = setTimeout(() => {
      calls.get(tokenId)!.isRecent = false;
    }, HOST_SILENCE_MS).unref();
    calls.set(tokenId, { at, isRecent: true, silence });
  };
  return {
    record,
    bind: (connection, tokenId) => {
      tokens.set(connection, tokenId);
    },
    heard: (connection) => {
      const tokenId = tokens.get(connection);
      if (tokenId) record(tokenId);
    },
    of: (tokenIds) => {
      const known = tokenIds.flatMap((tokenId) => calls.get(tokenId) ?? []);
      return {
        lastAt:
          known
            .map(({ at }) => at)
            .sort()
            .at(-1) ?? null,
        isRecent: known.some(({ isRecent }) => isRecent),
      };
    },
    hasListened: () => hasListened,
  };
}
