import { workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import {
  recordDurableOriginalCommitInTransaction,
  writeCommandRequestRecordInDb,
} from '../storage/receipt-table-writes.js';

export type ReceiptSetup =
  | { kind: 'original'; input: Parameters<typeof recordDurableOriginalCommitInTransaction>[1] }
  | {
      kind: 'command';
      workspaceId: string;
      input: Parameters<typeof writeCommandRequestRecordInDb>[1];
    };

const { path, receipt }: { path: string; receipt: ReceiptSetup } = workerData;
const sqlite = new Database(path, { fileMustExist: true });
try {
  sqlite.pragma('synchronous = FULL');
  sqlite
    .transaction(() => {
      if (receipt.kind === 'original') {
        recordDurableOriginalCommitInTransaction(sqlite, receipt.input);
      } else {
        writeCommandRequestRecordInDb(
          { scope: 'workspace', workspaceId: receipt.workspaceId, sqlite },
          receipt.input
        );
      }
    })
    .immediate();
} finally {
  sqlite.close();
}
