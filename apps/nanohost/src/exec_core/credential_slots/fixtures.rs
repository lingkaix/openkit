//! Test-only fixtures for `exec_core::credential_slots`.

use super::{CredentialSlot, SlotPairPaths, SlotWriteError, SlotWriteMaterial};

impl SlotPairPaths {
    pub(crate) fn write_credential_slot_fixture(
        &self,
        slot: CredentialSlot,
        material: &SlotWriteMaterial,
    ) -> Result<(), SlotWriteError> {
        super::write_credential_slot(self, slot, material)
    }
}
