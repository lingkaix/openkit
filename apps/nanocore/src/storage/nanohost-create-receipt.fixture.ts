import type Database from 'better-sqlite3';
import type { openNanoHostTestOwner } from '../test-support/nanohost-owner.js';
import { seedReceipt } from '../test-support/receipt-setup.js';

type NanoHostOwnerFixture = ReturnType<typeof openNanoHostTestOwner>;
type ReceiptInput = Parameters<typeof seedReceipt>[1];

export function seedNanoHostCreateReceipt(native: NanoHostOwnerFixture, receipt: ReceiptInput) {
  return seedReceipt(native.sqlite.name, receipt);
}

export function readNanoHostCreateReceiptNative<T>(
  native: NanoHostOwnerFixture,
  read: (sqlite: Database.Database) => T
): T {
  return read(native.sqlite);
}
