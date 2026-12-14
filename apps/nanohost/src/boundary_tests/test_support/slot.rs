use crate::exec_core::{CredentialSelectionContext, SlotPairPaths};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::SystemTime;

pub(crate) const IDENTITY: &str = "nanohost_test_identity";
pub(crate) const DEPLOYMENT: &str = "deployment_test";
pub(crate) const SECRET_A: &str = "okt_FAKE_ca09";
static FIXTURE_SEQ: AtomicU64 = AtomicU64::new(0);

pub(crate) struct Fixture {
    pub(crate) root: PathBuf,
    pub(crate) paths: SlotPairPaths,
    pub(crate) context: CredentialSelectionContext,
}

impl Fixture {
    pub(crate) fn new() -> Self {
        let root = std::env::temp_dir().join(format!(
            "nanohost-credential-slots-{}-{}-{}",
            std::process::id(),
            FIXTURE_SEQ.fetch_add(1, Ordering::Relaxed),
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        fs::create_dir_all(&root).expect("temp slot root");
        let paths = SlotPairPaths {
            slot_a_secret: root.join("A.token"),
            slot_a_companion: root.join("A.meta"),
            slot_b_secret: root.join("B.token"),
            slot_b_companion: root.join("B.meta"),
        };
        Self {
            root,
            paths,
            context: CredentialSelectionContext {
                identity_id: IDENTITY.to_string(),
                deployment_id: DEPLOYMENT.to_string(),
            },
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}
