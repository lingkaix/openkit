import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeRetrievalServices } from '../retrieval-service.js';
import { openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { createApp } from './app.js';
import { ensureLocalUser } from './local-user.js';
import { createTestStore, disposeTestStore } from './store.js';

/** Public Memory app over one fresh data root. Callers do not open the database. */
export function createFreshMemoryApp() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'memory-credential-create-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  const userId = ensureLocalUser(coreDb);
  const store = createTestStore({ dataRoot });
  const app = createApp({ coreDb, dataRoot, store });
  return {
    app,
    dataRoot,
    userId,
    close: async () => {
      await closeRetrievalServices();
      if (coreDb.sqlite.open) coreDb.sqlite.close();
      await disposeTestStore(dataRoot);
    },
  };
}
