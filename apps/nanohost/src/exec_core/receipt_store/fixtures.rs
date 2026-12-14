//! Test-only fixtures for `exec_core::receipt_store`.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::sync::atomic::Ordering as AtomicOrdering;

use super::{
    GuardedReceiptAdmission, GuardedReceiptSettlement, ReceiptKey, ReceiptWriterCmd,
    SharedReceiptStore, WriterReply,
};

impl SharedReceiptStore {
    pub(crate) fn committed_version_for_test(&self) -> u64 {
        self.committed_version.load(AtomicOrdering::SeqCst)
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
}
