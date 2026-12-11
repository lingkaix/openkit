/** The Host reports its own observed census; a reconnect supplies its next sequence. */
export function testNanoHostReadiness(
  physicalEpoch: string,
  hostSequence: number,
  receiptStoreId: string,
  inventory: {
    readonly liveSandboxes: readonly string[];
    readonly liveMounts: readonly string[];
  } = {
    liveSandboxes: [],
    liveMounts: [],
  }
) {
  return {
    physicalEpoch,
    receiptStoreId,
    predecessorFenced: true,
    ready: true,
    freshEmpty: inventory.liveSandboxes.length === 0 && inventory.liveMounts.length === 0,
    hostSequence,
    ...inventory,
  };
}
