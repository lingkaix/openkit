import {
  PI_INTERRUPT_REASON,
  PI_RESULT_CONTENT_MAX_BYTES,
  type PiFailureReason,
} from '@openkit/pi-runtime-contract';
import { isRecord } from '@openkit/protocol';

/** Settled result of one prompt on the resident session. */
export type PiTurnOutcome =
  | { readonly status: 'completed'; readonly assistantText: string }
  | { readonly status: 'failed'; readonly reason: PiFailureReason }
  | { readonly status: 'length'; readonly reason: 'pi-length' }
  | { readonly status: 'interrupted'; readonly reason: typeof PI_INTERRUPT_REASON };

/** The admitted route a settled assistant message must name. */
export interface PiAdmittedRoute {
  /** Adapter-owned provider alias. */
  readonly provider: string;
  /** Exact admitted logical model id for this Turn. */
  readonly model: string;
}

/** Assistant-message fields needed to report the terminal outcome. */
interface PiAssistantMessage extends Record<string, unknown> {
  readonly content: unknown[];
  readonly model: string;
  readonly provider: string;
  readonly role: 'assistant';
  readonly stopReason: string;
}

/** Reads the last assistant message from the final native agent_end before agent_settled. */
export class PiTurnOutcomeTracker {
  #candidate: PiAssistantMessage | null = null;
  #contradicted = false;
  #settled = false;

  /** Observes the session events of the current prompt. */
  public observe(event: { readonly type: string } & Record<string, unknown>): void {
    const type = event.type;
    if (
      this.#settled &&
      (type === 'message_end' ||
        type === 'turn_end' ||
        type === 'agent_end' ||
        type === 'agent_settled')
    ) {
      this.#contradicted = true;
      return;
    }
    if (type === 'agent_end') {
      const messages = Array.isArray(event.messages) ? event.messages : [];
      this.#candidate =
        event.willRetry === false
          ? readSettledAssistantMessage(
              messages.findLast((message) => isRecord(message) && message.role === 'assistant')
            )
          : null;
    } else if (type === 'agent_settled') {
      this.#settled = true;
    }
  }

  /**
   * Returns the outcome after the native loop settles or the prompt call terminates early.
   *
   * @param input Whether an interrupt was requested, whether the prompt call rejected, and the
   *   admitted route of this Turn.
   * @returns Interrupted when interrupted, otherwise length for proved exhaustion, completed with the final text, or failed when correlation, route, content structure, or the content bound does not hold.
   */
  public finish(input: {
    readonly interrupted: boolean;
    readonly promptFailed: boolean;
    readonly route: PiAdmittedRoute;
  }): PiTurnOutcome {
    if (input.interrupted) return { status: 'interrupted', reason: PI_INTERRUPT_REASON };
    if (input.promptFailed) return { status: 'failed', reason: 'pi-prompt-failed' };
    const candidate = this.#candidate;
    if (this.#contradicted || !this.#settled || !candidate) {
      return { status: 'failed', reason: 'pi-terminal-correlation-failed' };
    }
    if (candidate.provider !== input.route.provider || candidate.model !== input.route.model) {
      return { status: 'failed', reason: 'pi-route-mismatch' };
    }
    let contentBytes: number;
    try {
      contentBytes = Buffer.byteLength(JSON.stringify(candidate.content), 'utf8');
    } catch {
      return { status: 'failed', reason: 'pi-output-malformed' };
    }
    if (contentBytes > PI_RESULT_CONTENT_MAX_BYTES) {
      return { status: 'failed', reason: 'pi-output-too-large' };
    }
    const texts: string[] = [];
    for (const part of candidate.content) {
      if (!isRecord(part) || typeof part.type !== 'string') {
        return { status: 'failed', reason: 'pi-output-malformed' };
      }
      if (part.type !== 'text') continue;
      if (typeof part.text !== 'string') return { status: 'failed', reason: 'pi-output-malformed' };
      texts.push(part.text);
    }
    if (candidate.stopReason === 'error')
      return { status: 'failed', reason: 'pi-inference-failed' };
    if (candidate.stopReason === 'length') return { status: 'length', reason: 'pi-length' };
    if (candidate.stopReason === 'aborted') {
      return {
        status: 'failed',
        reason: 'Worker runtime stopped on its own without an OpenKit interrupt request.',
      };
    }
    const assistantText = texts.join('').trim();
    return assistantText
      ? { status: 'completed', assistantText }
      : { status: 'failed', reason: 'pi-final-message-empty' };
  }
}

/** Reads one settled assistant stop, length, abort, or inference-error message from agent_end. */
function readSettledAssistantMessage(value: unknown): PiAssistantMessage | null {
  if (
    !isRecord(value) ||
    value.role !== 'assistant' ||
    (value.stopReason !== 'stop' &&
      value.stopReason !== 'length' &&
      value.stopReason !== 'error' &&
      value.stopReason !== 'aborted') ||
    !Array.isArray(value.content) ||
    typeof value.provider !== 'string' ||
    typeof value.model !== 'string'
  ) {
    return null;
  }
  return value as PiAssistantMessage;
}
