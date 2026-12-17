import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';
import { z } from 'zod';

/** A verified account mismatch, distinct from an ordinary provider or decoding failure. */
export class CodexLoginAccountMismatchError extends Error {
  public constructor() {
    super('Codex Login account equality changed.');
  }
}

/** A fixed redacted classification; the upstream body is never retained on this error. */
class CodexLoginPermanentRefreshError extends Error {
  public constructor() {
    super('Codex Login refresh requires reauthentication.');
    this.name = 'CodexLoginPermanentRefreshError';
  }
}

type CodexLoginRefreshKind = 'aborted' | 'decode' | 'incomplete' | 'access' | 'provider';

/** Chooses a closed refresh kind. Provider and decoder text stay out of the forwarded cause. */
function codexLoginRefreshKind(error: unknown, signal: AbortSignal): CodexLoginRefreshKind {
  if (signal.aborted) return 'aborted';
  if (error instanceof SyntaxError || error instanceof z.ZodError) return 'decode';
  if (error instanceof Error && error.message === 'Codex Login access cannot be delivered.')
    return 'access';
  if (error instanceof Error && error.message === 'Codex Login refresh failed.')
    return 'incomplete';
  return 'provider';
}

/** Builds the forwarded cause from closed local class and code values. */
function codexLoginRefreshCause(kind: CodexLoginRefreshKind): Error {
  const cause = new Error('Codex Login refresh failed.');
  cause.name = 'CodexLoginRefreshError';
  Object.defineProperty(cause, 'code', {
    configurable: true,
    enumerable: false,
    value: kind,
    writable: true,
  });
  return cause;
}

/** The installed stock provider emits this envelope only for an actual non-success refresh response. */
function isPermanentStockRefreshFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const match = /^OpenAI Codex token refresh failed \((400|401)\): ([\s\S]*)$/.exec(error.message);
  const body = match?.[2];
  if (body === undefined || Buffer.byteLength(body, 'utf8') > 4096) return false;
  try {
    const payload: unknown = JSON.parse(body);
    return (
      typeof payload === 'object' &&
      payload !== null &&
      !Array.isArray(payload) &&
      Reflect.get(payload, 'error') === 'invalid_grant'
    );
  } catch {
    return false;
  }
}

/**
 * Refreshes private Login material through the stock Core provider, never a Worker callback.
 * Authorization, Use/Audit, canonical generation publication and native delivery remain caller-owned.
 * @param material Private auth JSON; never a filename or an ambient profile.
 * @param signal Original effect allowance, without automatic retries.
 * @param expectedAccountId Canonical equality key when refreshing an existing explicit reference.
 * @returns Verified private material and its equality key; neither belongs in public evidence.
 * @throws CodexLoginAccountMismatchError only for an explicit equality mismatch.
 */
export async function refreshCodexLoginMaterial(
  material: string,
  signal: AbortSignal,
  expectedAccountId?: string
): Promise<{ material: string; accountId: string; accessToken: string }> {
  try {
    const decoded = z
      .object({
        tokens: z
          .object({
            access_token: z.string().min(1),
            refresh_token: z.string().min(1),
            account_id: z
              .string()
              .min(1)
              .max(256)
              .refine(
                (value) => !value.includes('\0') && !value.includes('\r') && !value.includes('\n')
              ),
          })
          .passthrough(),
      })
      .passthrough()
      .parse(JSON.parse(material));
    if (expectedAccountId !== undefined && decoded.tokens.account_id !== expectedAccountId)
      throw new CodexLoginAccountMismatchError();
    const refreshed = await openaiCodexProvider().auth.oauth!.refresh(
      {
        type: 'oauth',
        access: decoded.tokens.access_token,
        refresh: decoded.tokens.refresh_token,
        expires: 0,
        accountId: decoded.tokens.account_id,
      },
      signal
    );
    if (
      typeof refreshed.accountId !== 'string' ||
      !refreshed.accountId ||
      !refreshed.access ||
      !refreshed.refresh
    )
      throw new Error('Codex Login refresh failed.');
    if (
      refreshed.accountId !== decoded.tokens.account_id ||
      (expectedAccountId !== undefined && refreshed.accountId !== expectedAccountId)
    )
      throw new CodexLoginAccountMismatchError();
    if (
      typeof refreshed.access !== 'string' ||
      Buffer.byteLength(refreshed.access) > 65_536 ||
      refreshed.access.includes('\0')
    )
      throw new Error('Codex Login access cannot be delivered.');
    return {
      accountId: refreshed.accountId,
      accessToken: refreshed.access,
      material: JSON.stringify({
        ...decoded,
        tokens: {
          ...decoded.tokens,
          access_token: refreshed.access,
          refresh_token: refreshed.refresh,
          account_id: refreshed.accountId,
        },
        last_refresh: new Date().toISOString(),
      }),
    };
  } catch (error) {
    if (error instanceof CodexLoginAccountMismatchError) throw error;
    if (!signal.aborted && isPermanentStockRefreshFailure(error))
      throw new CodexLoginPermanentRefreshError();
    // Decoder and provider objects can carry auth JSON. Forward only the closed local kind.
    const failure = new Error('Codex Login refresh failed.');
    Object.defineProperty(failure, 'cause', {
      configurable: true,
      enumerable: false,
      value: codexLoginRefreshCause(codexLoginRefreshKind(error, signal)),
      writable: true,
    });
    throw failure;
  }
}
