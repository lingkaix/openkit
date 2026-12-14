// Compiled as a child of workers, with precisely the same imports in both runs.
use crate::exec_core::SharedReceiptStore;

fn worker_ports(
    coordinator: &crate::epoch_runtime::EpochCoordinator,
    receipts: SharedReceiptStore,
    owner: super::OwnerControlBridge,
    vault: crate::epoch_runtime::StandingResourceVault,
) {
    let _ = (coordinator, &receipts, &owner, &vault);
    let _ = super::SandboxWorkerDeps::build(coordinator, receipts, owner, vault); //~ H10 E0599 build
}
