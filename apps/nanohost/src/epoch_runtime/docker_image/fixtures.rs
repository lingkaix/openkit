//! Test-only fixtures for `epoch_runtime::docker_image`.

use std::path::PathBuf;
use std::time::Duration;

use super::DockerImageBackend;

impl DockerImageBackend {
    pub(crate) fn with_probe_fixture(mut self, program: PathBuf, probe_budget: Duration) -> Self {
        self.program = program;
        self.probe_budget = probe_budget;
        self
    }
}

#[cfg(target_os = "linux")]
mod start_images {
    use super::*;
    use crate::durable_store::{ImageStore, StoreLineage, oci_manifest_digest, test_oci_archive};
    use std::fs::{self, File};
    use std::os::unix::fs::PermissionsExt;
    use std::time::Instant;

    // A private Docker with an empty name table. Loading a digest-only archive
    // makes the digest available, but an inspection by repository still fails.
    const DOCKER: &str = r#"#!/bin/sh
set -eu
cd "${0%/*}"
test "$DOCKER_HOST" = "unix://$PWD/docker.sock"
test "$1" = image
pin=$(cat pin)
digest=${pin##*@}
tag=${pin%@*}
case "$2" in
    pull)
        echo pull >> calls
        test ! -f offline
        test "$4" = "${tag%:*}@$digest"
        cp archive loaded
        echo "$tag" > name
        ;;
    save)
        test "$3" = "$digest"
        cat loaded
        ;;
    load)
        cat > loaded
        cmp -s archive loaded
        ;;
    tag)
        test "$3" = "$digest"
        test "$4" = "$tag"
        test -f loaded
        echo "$4" > name
        ;;
    inspect)
        test "$3" = --format
        test "$4" = '{{.Descriptor.digest}}'
        test "$5" = "$pin"
        test "$(cat name)" = "$tag"
        echo "$5" >> inspected
        echo "$digest"
        ;;
    *) exit 1 ;;
esac
"#;

    struct Fixture {
        root: PathBuf,
        store: ImageStore,
        docker: DockerImageBackend,
        digest: String,
        pin: String,
    }

    impl Fixture {
        fn new(case: &str) -> Self {
            let root =
                std::env::temp_dir().join(format!("start-images-{}-{case}", std::process::id()));
            fs::create_dir(&root).unwrap();
            let store = ImageStore::open(root.join("store"), root.join("epoch"), &[]).unwrap();
            let program = root.join("docker");
            fs::write(&program, DOCKER).unwrap();
            fs::set_permissions(&program, fs::Permissions::from_mode(0o700)).unwrap();
            let docker = DockerImageBackend::new(root.join("docker.sock"))
                .with_probe_fixture(program, Duration::from_secs(5));
            let bytes = test_oci_archive(case.as_bytes());
            let digest = oci_manifest_digest(&bytes).unwrap();
            let pin = format!("quay.io/ai-openshell/supervisor:0.1.10@{digest}");
            fs::write(root.join("archive"), bytes).unwrap();
            fs::write(root.join("pin"), &pin).unwrap();
            Self {
                root,
                store,
                docker,
                digest,
                pin,
            }
        }

        fn seed(&self) {
            self.store
                .admit_oci_file(
                    &self.digest,
                    File::open(self.root.join("archive")).unwrap(),
                    StoreLineage::Registry(self.pin.clone()),
                    1,
                )
                .unwrap();
        }

        fn offline(&self) {
            fs::write(self.root.join("offline"), []).unwrap();
        }

        fn damage(&self) {
            self.seed();
            let content = self.root.join("store/content").join(&self.digest[7..]);
            let mut bytes = fs::read(&content).unwrap();
            let layer = bytes.len() - 1536;
            bytes[layer] ^= 1;
            fs::write(content, bytes).unwrap();
        }

        fn prepare(&self) -> Result<(), &'static str> {
            let deadline = Instant::now() + Duration::from_secs(5);
            self.docker
                .prepare_start_image(&self.store, &self.pin, deadline)
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.root).unwrap();
        }
    }

    #[test]
    fn first_start_retains_the_pin_and_an_explicit_removal_downloads_it_again() {
        let f = Fixture::new("first");
        f.prepare().unwrap();
        let rows = f.store.list().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].lineage, Some(StoreLineage::Registry(f.pin.clone())));
        f.store.remove(&f.digest).unwrap();
        f.prepare().unwrap();
        assert_eq!(
            fs::read_to_string(f.root.join("calls")).unwrap(),
            "pull\npull\n"
        );
        f.store.read_verified(&f.digest).unwrap();
    }

    #[test]
    fn a_fresh_private_docker_resolves_the_exact_name_offline() {
        let f = Fixture::new("restart");
        f.seed();
        f.offline();
        f.prepare().unwrap();
        assert_eq!(
            fs::read_to_string(f.root.join("inspected")).unwrap().trim(),
            f.pin
        );
        assert!(!f.root.join("calls").exists());
    }

    #[test]
    fn damaged_content_is_replaced_before_use() {
        let f = Fixture::new("damage");
        f.damage();
        f.prepare().unwrap();
        assert_eq!(fs::read_to_string(f.root.join("calls")).unwrap(), "pull\n");
        f.store.read_verified(&f.digest).unwrap();
    }

    #[test]
    fn damaged_content_and_unavailable_registry_explain_the_failed_start() {
        let f = Fixture::new("offline");
        f.damage();
        f.offline();
        let reason = f.prepare().unwrap_err();
        assert!(
            reason.contains("damaged") && reason.contains("registry"),
            "{reason}"
        );
        assert!(!f.root.join("loaded").exists());
    }

    #[test]
    fn a_failed_upgrade_keeps_the_previous_pin_and_worker_when_full() {
        let f = Fixture::new("full");
        let mut kept = Vec::new();
        for (name, is_worker) in [("previous", false), ("worker", true)] {
            let bytes = test_oci_archive(name.as_bytes());
            let digest = oci_manifest_digest(&bytes).unwrap();
            let lineage = if is_worker {
                StoreLineage::LocalArchive(digest.clone())
            } else {
                StoreLineage::Registry(format!("quay.io/ai-openshell/supervisor:0.1.9@{digest}"))
            };
            let path = f.root.join(name);
            fs::write(&path, bytes).unwrap();
            f.store
                .admit_oci_file(&digest, File::open(path).unwrap(), lineage, 1)
                .unwrap();
            kept.push(digest);
        }
        f.store
            .set_capacity(f.store.capacity().unwrap().used)
            .unwrap();
        let reason = f.prepare().unwrap_err();
        assert!(reason.contains("capacity"), "{reason}");
        for digest in kept {
            f.store.read_verified(&digest).unwrap();
        }
    }
}
