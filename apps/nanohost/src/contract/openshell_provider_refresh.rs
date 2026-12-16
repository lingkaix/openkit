//! Static provider facility checks and the closed refresh-strategy vocabulary.
//! Stock delegated refresh configuration has no production caller.

use super::openshell_provider_policy::ProviderRefusal;
use openshell_sdk::raw::proto::ProviderCredentialRefreshStrategy;

/// Observed upstream facilities. Unknown is distinct from a supported facility.
#[derive(Clone, Copy, Debug, Default)]
pub struct ProviderFacilities {
    pub providers_v2: Option<bool>,
    pub endpoint_override: Option<bool>,
    pub effective_policy: Option<bool>,
    pub refresh_status: Option<bool>,
    pub stable_refresh_logs: Option<bool>,
}

/// Refuses before native effects when a required facility has not been proved.
pub fn require_facilities(
    facilities: &ProviderFacilities,
    delegated: bool,
) -> Result<(), ProviderRefusal> {
    if facilities.providers_v2 != Some(true)
        || facilities.effective_policy != Some(true)
        || (delegated
            && (facilities.endpoint_override != Some(true)
                || facilities.refresh_status != Some(true)))
    {
        return Err(ProviderRefusal::FacilityUnavailable);
    }
    Ok(())
}

/// Names only the five accepted strategies; unknown values never become static defaults.
#[allow(dead_code)]
pub fn strategy_name(strategy: i32) -> Result<&'static str, ProviderRefusal> {
    use ProviderCredentialRefreshStrategy as S;
    match S::try_from(strategy) {
        Ok(S::Static) => Ok("static"),
        Ok(S::External) => Ok("external"),
        Ok(S::Oauth2RefreshToken) => Ok("oauth2_refresh_token"),
        Ok(S::Oauth2ClientCredentials) => Ok("oauth2_client_credentials"),
        Ok(S::GoogleServiceAccountJwt) => Ok("google_service_account_jwt"),
        _ => Err(ProviderRefusal::EvidenceUnproved),
    }
}
