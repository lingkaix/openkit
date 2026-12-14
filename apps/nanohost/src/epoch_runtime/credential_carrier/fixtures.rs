//! Test-only fixtures for `epoch_runtime::credential_carrier`.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::path::Path;
use std::sync::Mutex;

use sha2::{Digest, Sha256};

use super::{CredentialCarrier, CredentialMount, INVALID};

impl CredentialCarrier {
    pub(crate) fn empty_for_test(root: &Path, sandbox_id: &str) -> Self {
        Self {
            namespace: None,
            root: root.to_path_buf(),
            sandbox_id: sandbox_id.to_owned(),
            bindings: Vec::new(),
            mount_points: Vec::new(),
            projection: None,
            staged_secrets: Mutex::new(Vec::new()),
        }
    }

    pub(crate) fn import(
        &mut self,
        sandbox_id: &str,
        relative: &Path,
        source: &crate::exec_core::VerifiedFile,
    ) -> Result<CredentialMount, &'static str> {
        self.write_binding(sandbox_id, relative, source, false)
    }

    pub(crate) fn rewrite(
        &mut self,
        sandbox_id: &str,
        relative: &Path,
        source: &crate::exec_core::VerifiedFile,
    ) -> Result<CredentialMount, &'static str> {
        self.write_binding(sandbox_id, relative, source, true)
    }

    pub(crate) fn replace(
        &mut self,
        sandbox_id: &str,
        address: &Path,
        expected_receipt: &str,
        receipt: &str,
        source: &crate::exec_core::VerifiedFile,
    ) -> Result<CredentialMount, &'static str> {
        let index = self
            .bindings
            .iter()
            .position(|(binding, _, _, _)| {
                serde_json::to_vec(&[
                    &binding.declaration_id,
                    &binding.plan_id,
                    &binding.receipt_id,
                ])
                .is_ok_and(|bytes| {
                    address.to_str() == Some(format!("{:x}", Sha256::digest(bytes)).as_str())
                })
            })
            .ok_or(INVALID)?;
        if self.bindings[index].3.as_deref() != Some(expected_receipt)
            || expected_receipt == receipt
        {
            return Err(INVALID);
        }
        let mount = self.write_binding(sandbox_id, address, source, true)?;
        self.bindings[index].3 = Some(receipt.to_string());
        Ok(mount)
    }
}
