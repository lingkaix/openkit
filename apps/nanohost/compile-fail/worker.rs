// Compiled as a child of workers, with precisely the same imports in both runs.
use crate::exec_core::SharedReceiptStore;

fn retirement(store: &SharedReceiptStore, request: &str) {
    let _ = store.lookup_receipt(request);
    let _ = store.ack(request); //~ H01 E0599 ack
}

fn worker_ports(
    coordinator: &crate::epoch_runtime::EpochCoordinator,
    receipts: SharedReceiptStore,
    owner: super::OwnerControlBridge,
    vault: crate::epoch_runtime::StandingResourceVault,
) {
    let _ = (coordinator, &receipts, &owner, &vault);
    let _ = super::SandboxWorkerDeps::build(coordinator, receipts, owner, vault); //~ H10 E0599 build
}
