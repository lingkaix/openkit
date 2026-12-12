import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { expect, it, onTestFinished } from 'vitest';
import { applyNativeScopeMigrations } from './migrate.js';
import { stagedWorkspaceReviews } from './schema/workspace-sync-records.js';

it('requires staged review status to agree with its retained payload on insert and decision', () => {
  const sqlite = new Database(':memory:');
  onTestFinished(() => {
    sqlite.close();
  });
  applyNativeScopeMigrations(sqlite, 'workspace');
  const db = drizzle(sqlite);
  const at = '2026-01-01T00:00:00.000Z';
  const insert = (payload: object) =>
    db
      .insert(stagedWorkspaceReviews)
      .values({
        workspaceId: 'workspace',
        reviewId: 'review',
        changeSetId: 'changes',
        artifactId: 'artifact',
        status: 'pending',
        payloadJson: JSON.stringify(payload),
        createdAt: at,
        updatedAt: at,
      })
      .run();
  for (const payload of [{}, { status: null }, { status: 'accepted' }]) {
    expect(() => insert(payload)).toThrow(/staged_workspace_reviews_status_check/);
  }
  insert({ status: 'pending' });
  expect(() => db.update(stagedWorkspaceReviews).set({ status: 'accepted' }).run()).toThrow(
    /staged_workspace_reviews_status_check/
  );
  const decision = { status: 'accepted', payloadJson: JSON.stringify({ status: 'accepted' }) };
  db.update(stagedWorkspaceReviews).set(decision).run();
  expect(db.select().from(stagedWorkspaceReviews).get()).toMatchObject(decision);
});
