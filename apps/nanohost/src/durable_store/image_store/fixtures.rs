//! Test-only fixtures for `durable_store::image_store`.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::fs::File;
use std::time::Instant;

use super::{ImageStore, StoreError, validate_digest};

impl ImageStore {
    pub(crate) fn read_verified_before(
        &self,
        digest: &str,
        deadline: Instant,
    ) -> Result<File, StoreError> {
        validate_digest(digest)?;
        let lock = self.try_lock()?;
        let result = self.open_verified_locked(digest, Some(deadline));
        drop(lock);
        result
    }
}
