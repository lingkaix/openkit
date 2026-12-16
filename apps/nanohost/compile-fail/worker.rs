// Compiled as a child of workers, with precisely the same imports in both runs.
use crate::contract::HostObjectAbsenceProof;
use crate::exec_core::{ExecutorOutcome, SharedReceiptStore};

fn retirement(store: &SharedReceiptStore, request: &str) {
    let _ = store.lookup_receipt(request);
    let _ = store.ack(request); //~ H01 E0599 ack
}

fn decide(wire: HostObjectAbsenceProof) -> Result<(), &'static str> {
    let _ = &wire;
    let key = crate::exec_core::StopVerifierMintKey::init(); //~ H09-key E0599 init
    let proof = crate::exec_core::ExactStopProof::mint(&key, wire)?; //~ H09-mint E0599 mint
    Ok(())
}

fn duplicate(outcome: ExecutorOutcome) {
    if let ExecutorOutcome::Absent { proof } = outcome {
        let _ = &proof;
        let _copy = proof.clone(); //~ H09-copy E0599 clone
    }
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
