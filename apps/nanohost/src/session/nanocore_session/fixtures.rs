//! Test-only fixtures for `session::nanocore_session`.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::future::Future;
use std::path::Path;
use std::sync::Arc;

use bytes::Bytes;
use tokio::io::{AsyncRead, AsyncWrite};

use crate::exec_core::CredentialSelectionContext;

use super::{
    CredentialPresentationOutcome, EstablishedOuterSession, OuterSessionFailure, RawImportEntry,
    SessionSender,
};

impl SessionSender {
    /// Wraps a raw test H2 sender in an open `SessionSender` for unit/boundary fixtures.
    #[allow(dead_code)]
    pub(crate) fn for_test(sender: h2::client::SendRequest<Bytes>) -> Self {
        Self::new(
            sender,
            Arc::new(std::sync::atomic::AtomicBool::new(false)),
            crate::exec_core::EpochCancelToken::new(),
        )
    }
}

impl EstablishedOuterSession {
    pub(crate) async fn run_outer_session_fixture<IO, R, D, F>(
        io: IO,
        authority: &str,
        context: &CredentialSelectionContext,
        presentation: &CredentialPresentationOutcome,
        reconnect_after: Option<u64>,
        readiness: (
            &str,
            &str,
            tokio::time::Instant,
            Option<Arc<crate::observe::InspectionState>>,
            R,
        ),
        dispatch: D,
    ) -> Result<u64, OuterSessionFailure>
    where
        IO: AsyncRead + AsyncWrite + Unpin + Send + 'static,
        R: FnOnce() -> Result<Option<tokio::time::Instant>, OuterSessionFailure>,
        D: FnOnce(u64, h2::client::SendRequest<Bytes>) -> F,
        F: Future<Output = Result<(), OuterSessionFailure>>,
    {
        super::run_outer_session(
            io,
            authority,
            context,
            presentation,
            reconnect_after,
            readiness,
            dispatch,
        )
        .await
    }

    pub(crate) async fn fetch_transfer_import_bytes_fixture(
        authority: &str,
        sender: &mut h2::client::SendRequest<Bytes>,
        object_id: &str,
        staging_root: &Path,
        seal_on_complete: bool,
    ) -> Result<(RawImportEntry, Option<serde_json::Value>), &'static str> {
        super::fetch_transfer_import_bytes(
            authority,
            &super::SessionSender::for_test(sender.clone()),
            object_id,
            staging_root,
            seal_on_complete,
        )
        .await
    }

    pub(crate) async fn exchange_objects_fixture(
        authority: &str,
        sender: &mut h2::client::SendRequest<Bytes>,
        inventory: &crate::contract::HostObjectInventory,
    ) -> Result<(crate::contract::HostDesiredSet, String), OuterSessionFailure> {
        super::exchange_objects_inner(
            authority,
            &super::SessionSender::for_test(sender.clone()),
            inventory,
        )
        .await
    }
}
