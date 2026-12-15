import { isDeepStrictEqual } from 'node:util';
import {
  AuditEventSchema,
  KnowledgeNotebookAdmissionSchema,
  UserIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { readAuditEventRowV1 } from '../policy/retained-records-v1.js';
import {
  assertControlProductWriter,
  ControlProductPreconditionError,
} from './control-product-writer.js';
import { applyControlAdmission } from './control-store-admission.js';
import { CommandReceiptSchema } from './control-store-admission-codecs.js';
import { applyControlUserPolicyCommand } from './control-store-capability.js';
import { nativeUserDatabasePath } from './control-store-products.js';
import type { UserDb } from './db.js';
import { readNotebookAdmissionRows } from './user-memory-records.js';

const audit = {
  userId: UserIdSchema,
  event: AuditEventSchema.strict().extend({
    workspaceId: z.null(),
    category: z.literal('knowledge'),
    outcome: z.literal('succeeded'),
    createdAt: z.string().datetime(),
    occurredAt: z.string().datetime(),
  }),
};

/** Each variant is exactly one native Unit. Git publication remains between admit and complete. */
export const UserNotebookStageSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('admit'), ...audit }),
  z.strictObject({ kind: z.literal('initialize'), ...audit }),
  z.strictObject({ kind: z.literal('review'), ...audit }),
  z.strictObject({ kind: z.literal('complete'), ...audit, receipt: CommandReceiptSchema }),
  z.strictObject({
    kind: z.literal('maintenance'),
    userId: UserIdSchema,
    receipt: CommandReceiptSchema,
  }),
]);
export type UserNotebookStage = z.infer<typeof UserNotebookStageSchema>;

function requireFact(value: unknown): asserts value {
  if (!value) throw new ControlProductPreconditionError();
}

/** Only completed publications advance the native revision. Abandoned admissions are not heads. */
function checkRevision(
  db: UserDb,
  input: Extract<UserNotebookStage, { kind: 'admit' | 'complete' | 'initialize' }>
): boolean {
  const { event } = input;
  const evidence = KnowledgeNotebookAdmissionSchema.parse(event.notebookAdmission);
  requireFact(
    evidence.ownerScope.kind === 'user' &&
      evidence.ownerScope.userId === db.userId &&
      evidence.requestId === event.requestId
  );
  const last = db.sqlite
    .prepare(`SELECT * FROM audit_events WHERE workspace_id IS NULL
    AND notebook_admission_json IS NOT NULL AND action <> 'knowledge.notebook.admit'
    AND outcome = 'succeeded' ORDER BY rowid DESC LIMIT 1`)
    .get();
  const head = last
    ? KnowledgeNotebookAdmissionSchema.parse(readAuditEventRowV1(last).notebookAdmission)
    : null;
  if (head) requireFact(head.ownerScope.kind === 'user' && head.ownerScope.userId === db.userId);
  if (input.kind === 'initialize') {
    requireFact(event.action === 'knowledge.notebook.initialize' && evidence.baseRevision === null);
    if (isDeepStrictEqual(head, evidence)) return false;
  }
  requireFact((head?.candidateRevision ?? null) === evidence.baseRevision);
  if (input.kind === 'admit') {
    requireFact(event.action === 'knowledge.notebook.admit');
    return true;
  }
  const admitted = readNotebookAdmissionRows(
    db.sqlite,
    null,
    evidence.requestId,
    'knowledge.notebook.admit'
  );
  requireFact(
    admitted.some((row) => {
      const prior = readAuditEventRowV1(row);
      return (
        prior.resource === event.resource && isDeepStrictEqual(prior.notebookAdmission, evidence)
      );
    })
  );
  if (input.kind === 'initialize') return true;
  const { receipt } = input;
  requireFact(receipt.requestId === event.requestId);
  if (receipt.command === 'knowledge.notebook.create') {
    requireFact(event.action === 'knowledge.notebook.initialize' && evidence.baseRevision === null);
  } else {
    requireFact(event.action === receipt.command && receipt.inputHash === evidence.inputDigest);
  }
  if (receipt.command === 'knowledge.source.register') {
    requireFact(event.resource === `knowledge-source:${receipt.response.id}`);
  } else {
    requireFact(
      receipt.response.kind === 'knowledge_notebook_revision' &&
        receipt.response.id === evidence.candidateRevision
    );
  }
  return true;
}

/** Called only inside the verified User writer savepoint. A refused receipt rolls back its Audit. */
export function applyUserNotebookStage(db: UserDb, input: UserNotebookStage): null {
  assertControlProductWriter(db.sqlite);
  requireFact(db.userId === input.userId);
  nativeUserDatabasePath(db);
  if (input.kind === 'maintenance') {
    requireFact(
      input.receipt.command === 'knowledge.maintain' || input.receipt.command === 'knowledge.tell'
    );
  } else {
    const { event } = input;
    if (input.kind === 'review') {
      requireFact(
        event.action === 'knowledge.proposal.decide' &&
          event.resource?.startsWith('knowledge-proposal:') &&
          !event.notebookAdmission
      );
      requireFact(
        !db.sqlite
          .prepare(
            'SELECT 1 FROM audit_events WHERE request_id = ? AND action = ? AND resource = ? LIMIT 1'
          )
          .get(event.requestId, event.action, event.resource)
      );
    } else if (!checkRevision(db, input)) return null;
    applyControlUserPolicyCommand(db, { kind: 'user-audit', userId: input.userId, event });
  }
  if (input.kind === 'complete' || input.kind === 'maintenance') {
    applyControlAdmission(db, { kind: 'command-receipt', stage: 'record', receipt: input.receipt });
  }
  return null;
}
