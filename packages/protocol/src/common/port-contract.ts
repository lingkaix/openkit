import type { WorkOwner } from '../models/work-owner.js';

/** The module that owns the evidence or raises a safe refusal. */
export type ModuleOwner =
  | 'contracts'
  | 'files'
  | 'database'
  | 'identity'
  | 'policy'
  | 'history'
  | 'hosts'
  | 'execution'
  | 'workspace'
  | 'vault'
  | 'gateway'
  | 'channels'
  | 'supply'
  | 'knowledge'
  | 'light-apps'
  | 'environment-provider'
  | 'nanohost-node-link'
  | 'harness-adapter'
  | 'worker-shim'
  | 'entry';

/** Durable original-request lookup. Supply this only if the owner can inspect the request by it. */
export interface PortReadBackKey {
  readonly owner: ModuleOwner;
  readonly scope:
    | WorkOwner
    | { readonly kind: 'user'; readonly userId: string }
    | { readonly kind: 'light-app'; readonly workspaceId: string; readonly appId: string }
    | { readonly kind: 'thread'; readonly owner: WorkOwner; readonly threadId: string };
  readonly operation: string;
  readonly requestId: string;
  readonly correlationId?: string;
}

/** The owner's redacted refusal. Do not copy native error text into it. */
export interface PortRefusal<Code extends string> {
  readonly code: Code;
  readonly message: string;
  readonly owner: ModuleOwner;
}

/** S-5: an unproved effect acknowledgement does not authorize replay. Null means no durable lookup exists. */
export type PortOutcome<T, Code extends string = string> =
  | { readonly status: 'committed'; readonly value: T }
  | { readonly status: 'refused-before-post'; readonly refusal: PortRefusal<Code> }
  | {
      readonly status: 'unknown-after-post';
      readonly readBackKey: PortReadBackKey | null;
      readonly reason: string;
    };

/**
 * Settle one effect using the owner's typed proof of a pre-post refusal. A rollback reported by
 * an effect owner is not, by itself, proof that the request was never posted. Diagnostics stay
 * with the owner; an unknown result must not include the thrown value or authorize a replay.
 */
export async function settle<T, Code extends string>(
  run: () => Promise<T>,
  readBackKey: PortReadBackKey | null,
  prePostRefusal?: (error: unknown) => PortRefusal<Code> | undefined
): Promise<PortOutcome<T, Code>> {
  try {
    return { status: 'committed', value: await run() };
  } catch (error) {
    const refusal = prePostRefusal?.(error);
    return refusal
      ? { status: 'refused-before-post', refusal }
      : {
          status: 'unknown-after-post',
          readBackKey,
          reason: 'The effect acknowledgement is unproved.',
        };
  }
}
