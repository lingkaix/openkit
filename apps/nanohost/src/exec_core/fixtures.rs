//! Test-only fixtures for `exec_core` boundary tests.

use super::credential_slots::{CredentialSlot, SlotPairPaths, SlotWriteError, SlotWriteMaterial};

/// Test-only missing-Stop observation hook.
pub trait ReconnectGateHook: Send + Sync {
    fn missing_stop(&self);
    fn successor(&self);
}

pub(crate) fn write_credential_slot(
    paths: &SlotPairPaths,
    slot: CredentialSlot,
    material: &SlotWriteMaterial,
) -> Result<(), SlotWriteError> {
    paths.write_credential_slot_fixture(slot, material)
}
