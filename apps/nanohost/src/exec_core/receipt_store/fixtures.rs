//! Test-only fixtures for `exec_core::receipt_store`.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use arc_swap::ArcSwap;

use super::{
    GuardedReceiptAdmission, GuardedReceiptSettlement, ReceiptIndexSnapshot, ReceiptKey,
    ReceiptRetirePermit, ReceiptStoreFrame, ReceiptWriterCmd, SharedReceiptStore, StoreIdentity,
    WriterReply,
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
            .send(ReceiptWriterCmd::SeedAdmittedForTest {
                key: key.clone(),
                reply: WriterReply::Sync(tx),
            })
            .map_err(|_| "receipt writer thread unavailable".to_owned())?;
        rx.recv()
            .map_err(|_| "receipt writer thread unavailable".to_owned())?
    }

    pub(crate) fn seed_settled_for_test(
        &self,
        key: &ReceiptKey,
        settlement: GuardedReceiptSettlement,
    ) -> Result<(), String> {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        self.writer_tx
            .send(ReceiptWriterCmd::SeedSettledForTest {
                key: key.clone(),
                settlement,
                reply: WriterReply::Sync(tx),
            })
            .map_err(|_| "receipt writer thread unavailable".to_owned())?;
        rx.recv()
            .map_err(|_| "receipt writer thread unavailable".to_owned())?
    }

    pub(crate) fn ack_verified_for_test(
        &self,
        key: &ReceiptKey,
        expected_origin_epoch: &str,
    ) -> std::io::Result<()> {
        let Some(expected) = self
            .snapshot()
            .settled_record_identity_for_key(key, expected_origin_epoch)
        else {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "receipt is not settled for the requested owner",
            ));
        };
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        self.writer_tx
            .send(ReceiptWriterCmd::Retire {
                permit: ReceiptRetirePermit::mint_from_t18(key.clone(), expected),
                reply: WriterReply::Sync(tx),
            })
            .map_err(|_| std::io::Error::other("receipt writer thread unavailable"))?;
        rx.recv()
            .map_err(|_| std::io::Error::other("receipt writer thread unavailable"))?
    }
}
