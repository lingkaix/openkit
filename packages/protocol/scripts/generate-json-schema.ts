import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import { ChannelRequestSchema, ChannelResponseSchema } from '../src/channel.js';
import {
  ActorRefSchema,
  ApiErrorSchema,
  ApprovalRequestSchema,
  ArtifactSchema,
  AuditEventSchema,
  CapabilityCallSchema,
  MetaResponseSchema,
  PolicyDecisionV1Schema,
  PolicyDocumentV1Schema,
  PolicyInvocationV1Schema,
  PolicyWriteOutcomeV1Schema,
  PolicyWriteProposalV1Schema,
  SandboxAttachmentSelectorSchema,
  SandboxPhysicalStopResultSchema,
  SseEventEnvelopeSchema,
  StopReasonSchema,
  ThreadSchema,
  TurnSchema,
  UsageRecordSchema,
  WorkspaceRecordSchema,
} from '../src/index.js';

/**
 * Resolves the directory that receives generated JSON Schema files.
 */
function outputDirectory(argv: readonly string[]): string {
  const index = argv.indexOf('--out-dir');
  if (index === -1) return path.resolve(process.cwd(), 'generated/json-schema');
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error('--out-dir needs a directory');
  return path.resolve(process.cwd(), value);
}

/**
 * Writes selected protocol schemas as JSON Schema files.
 */
async function main(): Promise<void> {
  const outputDir = outputDirectory(process.argv.slice(2));

  await mkdir(outputDir, { recursive: true });

  const schemaMap = {
    'channel-request-v1.schema.json': ChannelRequestSchema,
    'channel-response-v1.schema.json': ChannelResponseSchema,
    'policy-document-v1.schema.json': PolicyDocumentV1Schema,
    'policy-decision-v1.schema.json': PolicyDecisionV1Schema,
    'policy-invocation-v1.schema.json': PolicyInvocationV1Schema,
    'policy-write-proposal-v1.schema.json': PolicyWriteProposalV1Schema,
    'policy-write-outcome-v1.schema.json': PolicyWriteOutcomeV1Schema,
    'actor-ref.schema.json': ActorRefSchema,
    'workspace.schema.json': WorkspaceRecordSchema,
    'thread.schema.json': ThreadSchema,
    'turn.schema.json': TurnSchema,
    'stop-reason.schema.json': StopReasonSchema,
    'artifact.schema.json': ArtifactSchema,
    'approval.schema.json': ApprovalRequestSchema,
    'capability-call.schema.json': CapabilityCallSchema,
    'usage-record.schema.json': UsageRecordSchema,
    'audit-event.schema.json': AuditEventSchema,
    'event.schema.json': SseEventEnvelopeSchema,
    'error.schema.json': ApiErrorSchema,
    'meta.schema.json': MetaResponseSchema,
    'sandbox-attachment-selector.schema.json': SandboxAttachmentSelectorSchema,
    'sandbox-physical-stop-result.schema.json': SandboxPhysicalStopResultSchema,
  } as const;

  for (const [filename, schema] of Object.entries(schemaMap)) {
    // Describe what a program may send, before descriptive extension fields are stripped.
    const jsonSchema = z.toJSONSchema(
      schema,
      schema === ChannelRequestSchema ? { io: 'input' } : {}
    );
    await writeFile(path.join(outputDir, filename), JSON.stringify(jsonSchema, null, 2));
  }
}

await main();
