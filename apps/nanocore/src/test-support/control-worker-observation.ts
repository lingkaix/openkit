import {
  isControlWorkerReply,
  isCoreWriteWireReplyEnvelope,
} from '../storage/control-store-worker-protocol.js';
import { isCoreWriteWireCommandEnvelope } from '../storage/core-write-ports.js';

/** Observe the original command and reply. The Worker always receives the original frame. */
export function observedWorkerCommand(frame: unknown): Record<string, unknown> | undefined {
  if (!isCoreWriteWireCommandEnvelope(frame)) return undefined;
  return { ...frame.command, id: frame.id, version: frame.protocolVersion };
}

export function observedWorkerReply(frame: unknown): Record<string, unknown> | undefined {
  if (!isCoreWriteWireReplyEnvelope(frame) || !isControlWorkerReply(frame.reply)) return undefined;
  return frame.reply;
}
