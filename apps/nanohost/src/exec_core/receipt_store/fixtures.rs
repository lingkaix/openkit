//! Test-only fixtures for `exec_core::receipt_store`.
#![allow(clippy::disallowed_methods, clippy::disallowed_types, dead_code)]

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use arc_swap::ArcSwap;

use super::{
    AdmitReply, GuardedReceiptAdmission, GuardedReceiptSettlement, ReceiptIndexSnapshot,
    ReceiptKey, ReceiptStoreFrame, ReceiptWriterCmd, SettlePermit, SettleReply, SharedReceiptStore,
    StoreIdentity, WriterReply,
};

impl ReceiptIndexSnapshot {
    /// Test-only empty placeholder snapshot (moved out of production per R2-1 B1).
    pub(crate) fn empty() -> Arc<Self> {
        Arc::new(Self {
            root: Arc::new(ArcSwap::from_pointee(ReceiptStoreFrame::new_healthy(
                StoreIdentity {
                    schema_version: 1,
                    identity_id: String::new(),
                    deployment_id: String::new(),
                    store_instance_id: String::new(),
                    current_physical_epoch: String::new(),
                    last_readiness_generation: 0,
                    retired_in_current_epoch: BTreeSet::new(),
                },
                BTreeMap::new(),
            ))),
            reconnect_gate: None,
        })
    }
}

impl SharedReceiptStore {
    pub(crate) fn committed_version_for_test(&self) -> u64 {
        let frame = self.index.root.load();
        frame.published_version() + u64::from(frame.has_in_progress())
    }

    pub(crate) fn seed_admitted_for_test(
        &self,
        key: &ReceiptKey,
    ) -> Result<GuardedReceiptAdmission, String> {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        self.writer_tx
            .send(ReceiptWriterCmd::WriteAdmitted {
                ctx: None,
                key: key.clone(),
                state: None,
                test_seed: true,
                reply: WriterReply::Sync(tx),
            })
            .map_err(|_| "receipt writer thread unavailable".to_owned())?;
        match rx
            .recv()
            .map_err(|_| "receipt writer thread unavailable".to_owned())?
        {
            AdmitReply::First(permit) => Ok(GuardedReceiptAdmission::First(permit)),
            AdmitReply::PendingInFlight => Ok(GuardedReceiptAdmission::PendingInFlight),
            AdmitReply::Replay(evidence) => Ok(GuardedReceiptAdmission::Replay(evidence)),
            AdmitReply::Aborted(reason) => Err(reason.to_string()),
            AdmitReply::RefusedPreDisk(refusal) => Err(refusal.to_string()),
            AdmitReply::Uncertain(err) => Err(err),
        }
    }

    pub(crate) fn seed_settled_for_test(
        &self,
        key: &ReceiptKey,
        settlement: GuardedReceiptSettlement,
    ) -> Result<(), String> {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        self.writer_tx
            .send(ReceiptWriterCmd::WriteSettled {
                permit: SettlePermit::TestSeed(key.clone()),
                settlement,
                reply: WriterReply::Sync(tx),
            })
            .map_err(|_| "receipt writer thread unavailable".to_owned())?;
        match rx
            .recv()
            .map_err(|_| "receipt writer thread unavailable".to_owned())?
        {
            SettleReply::Settled => Ok(()),
            other => Err(other.to_string()),
        }
    }
}
