import { openAdmittedTestNanoHost } from '../../test-support/admitted-nanohost.js';
import { seedReceipt } from '../../test-support/receipt-setup.js';
import { type CoreDb, serverStoragePath } from '../db.js';

type ReceiptInput = Parameters<typeof seedReceipt>[1];

/** Admits the Core root's NanoHost owner and seeds one Create receipt in that same root. */
export async function seedAdmittedNanoHostCreateReceipt(coreDb: CoreDb, receipt: ReceiptInput) {
  await openAdmittedTestNanoHost(coreDb);
  await seedReceipt(serverStoragePath(coreDb.dataRoot, 'nanohost'), receipt);
}
