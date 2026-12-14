//! Bounded allowlisted native observations, never raw upstream records or diagnostics.

use super::openshell_provider_policy::ProviderRefusal;
use openshell_sdk::raw::proto::Provider;
use serde_json::{Value, json};

fn timestamp_ms(value: Option<&prost_types::Timestamp>) -> Result<i64, ProviderRefusal> {
    let Some(value) = value else {
        return Ok(0);
    };
    if value.seconds < 0 || !(0..1_000_000_000).contains(&value.nanos) {
        return Err(ProviderRefusal::EvidenceUnproved);
    }
    value
        .seconds
        .checked_mul(1000)
        .and_then(|seconds| seconds.checked_add(i64::from(value.nanos / 1_000_000)))
        .ok_or(ProviderRefusal::EvidenceUnproved)
}

/// Omits credential values, config, labels, annotations and account or native locators.
/// Lineage must be supplied by the authorized Core consumer, never inferred from native names.
pub(crate) fn normalize_provider(provider: &Provider) -> Result<Value, ProviderRefusal> {
    if provider.metadata.is_none()
        || provider.credentials.len() > 64
        || provider.config.len() > 64
        || provider.credential_expiration_times.len() > 64
    {
        return Err(ProviderRefusal::EvidenceUnproved);
    }
    let mut expiring_count = 0;
    for value in provider.credential_expiration_times.values() {
        expiring_count += usize::from(timestamp_ms(Some(value))? > 0);
    }
    Ok(
        json!({"credentialCount":provider.credentials.len(),"expiringCredentialCount":expiring_count}),
    )
}
