//! Test-only fixtures for `exec_core::capabilities`.

use super::{AttemptId, WriterAbsenceProof};

impl AttemptId {
    pub(crate) fn for_test(id: u64) -> Self {
        Self(id)
    }
}

impl<'a> WriterAbsenceProof<'a> {
    pub(crate) fn fixture(original: Option<&'a str>) -> Self {
        Self(original)
    }
}
