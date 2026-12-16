//! NanoHost realization of the three Environment Provider Contract operations.
//!
//! See docs/core/runtime-model.md, Environment Provider And Worker Shim.
//! Physical mutations use BoundAddress. Unbound orders exist only in provider fixtures.

use super::fault::EpochFault;
#[cfg(test)]
use super::fixtures::{KeepAbsent, KeepPresent, LifecycleEffectError, Present};

/// The immediate outcome of a keep-absent order. Only the owner of the stop
/// unit can settle physical absence and authorize release.
#[derive(Debug, PartialEq, Eq)]
pub enum Absent {
    #[cfg(test)]
    CarrierClosed,
    /// Gateway NotFound for the original address. Retain the claim until the
    /// stop unit supplies independent physical absence proof.
    AwaitingPhysicalProof,
}

/// The absence declaration from the Environment Provider Contract.
#[derive(Debug, PartialEq, Eq)]
pub enum AbsenceProof {
    /// Stock inventory cannot join every accepted effect, so release waits for epoch renewal.
    EpochRenewalOnly,
}

/// A complete inventory observation for this provider connection. The owner
/// needs a predecessor-end witness separately to use a fresh empty inventory.
#[derive(Debug)]
#[allow(dead_code)]
pub struct ProviderInventory<S> {
    pub observed: Vec<S>,
    pub absence: AbsenceProof,
}

/// Environment Provider Contract operations on the provider's current epoch.
/// The outer session retains admission and owns rejection of stale authority.
pub trait EnvironmentProvider {
    #[cfg(test)]
    type Template;
    #[cfg(test)]
    type Envelope;
    #[cfg(test)]
    type Attachment;
    #[cfg(test)]
    type CarrierOrder;
    type Sandbox;
    #[cfg(test)]
    type Bridge;
    #[cfg(test)]
    type Monitor;

    #[cfg(test)]
    async fn keep_present(
        &self,
        operation_id: &str,
        order: KeepPresent<Self::Template, Self::Envelope, Self::Attachment, Self::CarrierOrder>,
    ) -> Result<Present<Self::Sandbox, Self::Bridge, Self::Monitor>, LifecycleEffectError>;

    #[cfg(test)]
    async fn keep_absent(&self, order: KeepAbsent<'_, Self::Bridge>) -> Result<Absent, EpochFault>;

    async fn report_inventory(&self) -> Result<ProviderInventory<Self::Sandbox>, EpochFault>;
}

