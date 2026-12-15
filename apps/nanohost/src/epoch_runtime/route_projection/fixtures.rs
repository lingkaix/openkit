//! Test-only fixtures for `epoch_runtime::route_projection`.

use std::sync::Arc;
use std::sync::atomic::AtomicBool;

use bytes::Bytes;

use super::SessionSender;

impl SessionSender {
    /// Wraps a raw test H2 sender in an open `SessionSender` for unit/boundary fixtures.
    #[allow(dead_code)]
    pub(crate) fn for_test(sender: h2::client::SendRequest<Bytes>) -> Self {
        Self::from_session_parts(sender, Arc::new(AtomicBool::new(false)))
    }
}
