import type Database from 'better-sqlite3';
import type { openNanoHostTestOwner } from '../../test-support/nanohost-owner.js';
import { seedReceipt } from '../../test-support/receipt-setup.js';

type NanoHostOwnerFixture = ReturnType<typeof openNanoHostTestOwner>;
type ReceiptInput = Parameters<typeof seedReceipt>[1];

export function seedNanoHostCreateReceipt(native: NanoHostOwnerFixture, receipt: ReceiptInput) {
  return seedReceipt(native.sqlite.name, receipt);
}

// Supplies the readNative callback for bindCreateReceiptRecovery (apps/nanocore/src/runtime/nanohost-create-settlement.ts:601).
export function bindCreateReceiptRecoveryReadNative(
  native: NanoHostOwnerFixture,
  onRead: () => void
) {
  return <T>(read: (sqlite: Database.Database) => T): T => {
    onRead();
    return read(native.sqlite);
  };
}
