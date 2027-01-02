//! Static provider facility checks and the closed refresh-strategy vocabulary.
//! Stock delegated refresh configuration has no production caller.

use super::openshell_provider_policy::ProviderRefusal;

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
