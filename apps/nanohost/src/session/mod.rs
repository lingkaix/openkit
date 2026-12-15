//! NanoCore authenticated outer-session transport facade (Rank 5).
//!
//! May depend ONLY on `contract` (0), `exec_core` (1), `observe` (2),
//! `durable_store` (3), and `epoch_runtime` (4).

mod nanocore_session;
#[cfg(test)]
mod fixtures;

pub(crate) use nanocore_session::{
    EstablishedOuterSession, OuterSessionDisposition, OuterSessionFailure, OuterSessionOperation,
    OuterSessionStage, RawImportEntry, SessionSender, TlsTrustMaterial, VerifiedSessionTransport,
    scope_member_failure,
};
#[cfg(test)]
pub(crate) use nanocore_session::{
    AsyncRustlsClientStream, CredentialPresentationOutcome, PolledEffectCommand, VerifiedSessionIo,
    build_verified_tls_client_config, connect_verified_session_transport,
    format_h2_driver_close, format_tls_processing_failure, prepare_verified_session_transport,
};

#[cfg(test)]
pub(crate) use fixtures::{exchange_objects, fetch_transfer_import_bytes, run_outer_session};
