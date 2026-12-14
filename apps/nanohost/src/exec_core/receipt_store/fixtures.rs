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

    pub(crate) fn ack_verified_for_test(
        &self,
        key: &ReceiptKey,
        expected_origin_epoch: &str,
    ) -> std::io::Result<()> {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        self.writer_tx
            .send(ReceiptWriterCmd::AckVerified {
                key: key.clone(),
                expected_origin_epoch: expected_origin_epoch.to_owned(),
                reply: WriterReply::Sync(tx),
            })
            .map_err(|_| std::io::Error::other("receipt writer thread unavailable"))?;
        rx.recv()
            .map_err(|_| std::io::Error::other("receipt writer thread unavailable"))?
    }

    /// Temporary test-only bridge for `host_writer_port_tests.rs:446` until TW ports it to
    /// `ack_verified_for_test`; delegates strictly to `AckVerified` after reading the test record.
    pub(crate) fn ack(&self, key: &str) -> std::io::Result<()> {
        let (_, record) = self.snapshot().lookup(key);
        let Some(rec) = record else {
            return Ok(());
        };
        let typed = if rec.operation == "sandbox.create" {
            ReceiptKey::Create {
                request_id: rec.request_id,
                attempt_id: rec.attempt_id,
                sandbox_id: rec.sandbox_id,
                storage_ref: rec.storage_ref,
                attachment_generation: rec.attachment_generation,
            }
        } else {
            ReceiptKey::Stop {
                delete_request_id: rec.request_id,
                sandbox_id: rec.sandbox_id,
                incarnation_id: rec.attempt_id,
            }
        };
        self.ack_verified_for_test(&typed, &rec.origin_physical_epoch)
    }
}
