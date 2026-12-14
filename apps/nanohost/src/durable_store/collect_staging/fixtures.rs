//! Test-only fixtures for `durable_store::collect_staging`.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::fs::OpenOptions;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::sync::Arc;

use sha2::{Digest, Sha256};

use super::{CandidateBody, StagedCandidate, WorkspaceCollectDelivery};

impl CandidateBody {
    pub(crate) fn bytes(&self) -> Vec<u8> {
        let mut bytes = Vec::new();
        while (bytes.len() as u64) < self.len() {
            bytes.extend(self.chunk(bytes.len() as u64, 65536).unwrap());
        }
        bytes
    }

    pub(crate) fn fixture(bytes: Vec<u8>) -> Self {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let path = std::env::temp_dir().join(format!(
            "openkit-candidate-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
            .unwrap();
        file.write_all(&bytes).unwrap();
        Self(Arc::new(StagedCandidate {
            file,
            path,
            len: bytes.len() as u64,
            digest: format!("sha256:{:x}", Sha256::digest(&bytes)),
        }))
    }
}

impl WorkspaceCollectDelivery {
    pub(crate) fn body(&self) -> Vec<u8> {
        match self {
            Self::Json { body, .. } => body.clone(),
            Self::Candidate(candidate) => candidate.body.bytes(),
        }
    }
}
