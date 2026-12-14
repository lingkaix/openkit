//! NanoCore authenticated outer-session transport facade (Rank 5).
//!
//! May depend ONLY on `contract` (0), `exec_core` (1), `observe` (2),
//! `durable_store` (3), and `epoch_runtime` (4).

mod nanocore_session;
#[cfg(test)]
mod fixtures;

pub(crate) use nanocore_session::{
    AsyncRustlsClientStream, CredentialPresentationOutcome, EstablishedOuterSession,
    OuterSessionDisposition, OuterSessionFailure, OuterSessionOperation, OuterSessionStage,
    PolledEffectCommand, RawImportEntry, TlsTrustMaterial, TransportSecurityDecision,
    VerifiedSessionIo, VerifiedSessionTransport, VerifiedTransportReject,
    after_authentication_rejection, build_verified_tls_client_config,
    classify_rendezvous_transport, connect_verified_session_transport,
    connect_verified_session_transport_with_ctx, establish_outer_session, exchange_objects,
    exchange_objects_with_ctx, fetch_object_build_input_with_ctx,
    fetch_transfer_collect_checks_with_ctx, fetch_transfer_import_bytes_with_ctx,
    format_h2_driver_close, format_tls_processing_failure, prepare_verified_session_transport,
    present_selected_credential, scope_member_failure, select_and_present_credential,
    tls_trust_permits_authoritative_session, upload_transfer_collect_candidate_with_ctx,
    upload_transfer_export_bytes_with_ctx,
};

#[cfg(test)]
pub(crate) use fixtures::{fetch_transfer_import_bytes, run_outer_session};
