//! Test-only fixtures for `session` boundary tests.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::future::Future;
use std::path::Path;
use std::sync::Arc;

use bytes::Bytes;
use tokio::io::{AsyncRead, AsyncWrite};

use crate::exec_core::CredentialSelectionContext;

use super::nanocore_session::{
    CredentialPresentationOutcome, EstablishedOuterSession, OuterSessionFailure, RawImportEntry,
    SessionSender,
};

pub(crate) async fn run_outer_session<IO, R, D, F>(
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
    EstablishedOuterSession::run_outer_session_fixture(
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

pub(crate) async fn fetch_transfer_import_bytes(
    authority: &str,
    sender: &mut h2::client::SendRequest<Bytes>,
    object_id: &str,
    staging_root: &Path,
    seal_on_complete: bool,
) -> Result<(RawImportEntry, Option<serde_json::Value>), &'static str> {
    super::nanocore_session::fetch_transfer_import_bytes_inner(
        None,
        authority,
        &SessionSender::for_test(sender.clone()),
        object_id,
        staging_root,
        seal_on_complete,
    )
    .await
}

pub(crate) async fn exchange_objects(
    authority: &str,
    sender: &mut h2::client::SendRequest<Bytes>,
    inventory: &crate::contract::HostObjectInventory,
) -> Result<(crate::contract::HostDesiredSet, String), OuterSessionFailure> {
    super::nanocore_session::exchange_objects_inner(
        authority,
        &SessionSender::for_test(sender.clone()),
        inventory,
    )
    .await
}
