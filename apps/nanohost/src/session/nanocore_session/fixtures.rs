//! Test-only fixtures for `session::nanocore_session`.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::future::Future;
use std::sync::Arc;

use bytes::Bytes;
use tokio::io::{AsyncRead, AsyncWrite};

use crate::exec_core::CredentialSelectionContext;

use super::{
    CredentialPresentationOutcome, EstablishedOuterSession, OuterSessionFailure, SessionSender,
};

impl SessionSender {
    /// Wraps a raw test H2 sender in an open `SessionSender` for unit/boundary fixtures.
    #[allow(dead_code)]
    pub(crate) fn for_test(sender: h2::client::SendRequest<Bytes>) -> Self {
        Self::new(
            sender,
            Arc::new(std::sync::atomic::AtomicU64::new(0)),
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
}
