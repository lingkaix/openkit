import { sha256CanonicalJson } from '@openkit/protocol/digest';
import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  ControlProductEntrySchema,
  ControlProductPreconditionError,
  decode,
} from './control-store-product-records.js';
import {
  commitInSingleFileTransaction,
  readDurableOriginalCommitByKey,
} from './lifecycle-commit-p03.js';
import {
  controlAgentSessions,
  controlProductEntries,
  controlThreads,
  controlTurns,
  controlWorkspaces,
} from './schema/work-product.js';
import type { WorkspaceAgentBootstrap } from './workspace-agent-bootstrap-codec.js';
import { initialWorkspaceAgentScope, writeAgentScopes } from './workspace-agent-native.js';

/** Publishes one stopped private product baseline and its original, before exposing the destination. */
export function commitWorkspaceAgentBootstrap(
  sqlite: Database.Database,
  input: WorkspaceAgentBootstrap
): void {
  const originalKey = `bootstrap:${input.importRequestKey}`;
  const owner = { kind: 'workspace', workspaceId: input.workspaceId } as const;
  const intent = {
    workspaceId: input.workspaceId,
    generation: input.generation,
    digest: sha256CanonicalJson(input),
  };
  const database = drizzle(sqlite);
  commitInSingleFileTransaction(
    sqlite,
    (db) => {
      const original = readDurableOriginalCommitByKey(db, originalKey);
      if (original) {
        if (original.committedState !== 'Stopped' || original.intentJson !== JSON.stringify(intent))
          throw new ControlProductPreconditionError();
        return { kind: 'idempotent', value: undefined };
      }
      for (const table of [
        controlWorkspaces,
        controlThreads,
        controlAgentSessions,
        controlTurns,
        controlProductEntries,
      ])
        if (database.select().from(table).limit(1).get())
          throw new ControlProductPreconditionError();
      return { kind: 'proceed', evidence: undefined };
    },
    () => {
      decode('workspace', input.workspace, owner);
      if (input.workspace.id !== input.workspaceId) throw new ControlProductPreconditionError();
    },
    () => {
      const metadata = (record: Record<string, unknown>) => ({
        id: String(record.id),
        schemaVersion: 1,
        revision: 1,
        recordJson: JSON.stringify(record),
      });
      database.insert(controlWorkspaces).values(metadata(input.workspace)).run();
      for (const thread of input.threads) {
        decode('thread', thread, owner);
        database
          .insert(controlThreads)
          .values({
            ...metadata(thread),
            workspaceId: input.workspaceId,
            status: String(thread.status),
          })
          .run();
      }
      const seen = new Set<string>();
      for (const scope of input.scopes) {
        if (scope.scopeRef !== scope.threadId || seen.has(scope.threadId))
          throw new ControlProductPreconditionError();
        seen.add(scope.threadId);
        const { key, fact } = initialWorkspaceAgentScope(
          sqlite,
          input.workspaceId,
          { ...scope, originalKey: input.importRequestKey },
          'Stopped',
          input.generation
        );
        writeAgentScopes(sqlite, scope.threadId, input.workspaceId, { [key]: fact });
      }
      for (const session of input.sessions) {
        decode('agent-session', session, owner);
        database
          .insert(controlAgentSessions)
          .values({
            ...metadata(session),
            workspaceId: String(session.workspaceId),
            threadId: String(session.threadId),
            status: String(session.status),
          })
          .run();
      }
      for (const turn of input.turns) {
        decode('turn', turn, owner);
        if (turn.status === 'pending' || turn.status === 'running')
          throw new ControlProductPreconditionError();
        database
          .insert(controlTurns)
          .values({
            ...metadata(turn),
            threadId: String(turn.threadId),
            agentSessionId: typeof turn.agentSessionId === 'string' ? turn.agentSessionId : null,
            status: String(turn.status),
          })
          .run();
      }
      for (const { input: raw, id, identity, readMetadata } of input.entries) {
        const entry = ControlProductEntrySchema.parse(raw);
        database
          .insert(controlProductEntries)
          .values({
            kind: entry.kind,
            turnId: entry.turnId,
            sequence: entry.sequence,
            id,
            revision: entry.expectedRevision + 1,
            schemaVersion: 1,
            contentJson: JSON.stringify(entry.content),
            identityJson: identity,
            readMetadataJson: readMetadata,
          })
          .run();
      }
    },
    () => ({
      originalKey,
      ownerModule: 'History',
      objectName: 'Agent',
      committedState: 'Stopped',
      intent,
      committedAt: input.timestamp,
    })
  );
}
