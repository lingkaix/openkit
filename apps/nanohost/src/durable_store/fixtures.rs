//! Test-only fixtures for `durable_store` (`oci_archive`, `persistent_volume`).
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use sha2::{Digest, Sha256};

use super::oci_archive::{
    AcquisitionError, digest_hex, host_oci_platform, verify_oci_archive, write_tar_octal,
};
use super::persistent_volume::{ImageStorageLayout, PersistentVolumeStore};

pub(crate) fn oci_manifest_digest(content: &[u8]) -> Result<String, AcquisitionError> {
    let mut archive = std::io::Cursor::new(content);
    verify_oci_archive(&mut archive, None).map(|verified| verified.digest)
}

pub(crate) fn test_oci_archive(payload: &[u8]) -> Vec<u8> {
    let config = format!(
        "{{\"architecture\":\"arm64\",\"os\":\"linux\",\"label\":\"{:x}\"}}",
        Sha256::digest(payload)
    );
    let layer = if payload.is_empty() {
        b"layer".as_slice()
    } else {
        payload
    };
    let config_digest = format!("sha256:{:x}", Sha256::digest(config.as_bytes()));
    let layer_digest = format!("sha256:{:x}", Sha256::digest(layer));
    let manifest = format!(
        "{{\"schemaVersion\":2,\"mediaType\":\"application/vnd.oci.image.manifest.v1+json\",\"config\":{{\"mediaType\":\"application/vnd.oci.image.config.v1+json\",\"digest\":\"{config_digest}\",\"size\":{}}},\"layers\":[{{\"mediaType\":\"application/vnd.oci.image.layer.v1.tar\",\"digest\":\"{layer_digest}\",\"size\":{}}}]}}",
        config.len(),
        layer.len(),
    );
    let manifest_digest = format!("sha256:{:x}", Sha256::digest(manifest.as_bytes()));
    let index = format!(
        "{{\"schemaVersion\":2,\"manifests\":[{{\"mediaType\":\"application/vnd.oci.image.manifest.v1+json\",\"digest\":\"{manifest_digest}\",\"size\":{}}}]}}",
        manifest.len(),
    );
    let mut archive = Vec::new();
    append_test_tar_member(
        &mut archive,
        "oci-layout",
        b"{\"imageLayoutVersion\":\"1.0.0\"}\n",
    );
    append_test_tar_member(&mut archive, "index.json", index.as_bytes());
    append_test_tar_member(
        &mut archive,
        &format!("blobs/sha256/{}", digest_hex(&manifest_digest).unwrap()),
        manifest.as_bytes(),
    );
    append_test_tar_member(
        &mut archive,
        &format!("blobs/sha256/{}", digest_hex(&config_digest).unwrap()),
        config.as_bytes(),
    );
    append_test_tar_member(
        &mut archive,
        &format!("blobs/sha256/{}", digest_hex(&layer_digest).unwrap()),
        layer,
    );
    archive.extend_from_slice(&[0_u8; 1024]);
    archive
}

pub(crate) fn append_test_tar_member(archive: &mut Vec<u8>, name: &str, contents: &[u8]) {
    append_test_tar_entry(archive, name, contents, b'0');
}

pub(crate) fn append_test_tar_directory(archive: &mut Vec<u8>, name: &str) {
    append_test_tar_entry(archive, name, &[], b'5');
}

pub(crate) fn append_test_tar_entry(
    archive: &mut Vec<u8>,
    name: &str,
    contents: &[u8],
    type_flag: u8,
) {
    let mut header = [0_u8; 512];
    header[..name.len()].copy_from_slice(name.as_bytes());
    write_tar_octal(&mut header[100..108], 0o600).unwrap();
    write_tar_octal(&mut header[108..116], 0).unwrap();
    write_tar_octal(&mut header[116..124], 0).unwrap();
    write_tar_octal(&mut header[124..136], contents.len() as u64).unwrap();
    write_tar_octal(&mut header[136..148], 0).unwrap();
    header[148..156].fill(b' ');
    header[156] = type_flag;
    header[257..263].copy_from_slice(b"ustar\0");
    header[263..265].copy_from_slice(b"00");
    let checksum = header.iter().map(|byte| u64::from(*byte)).sum::<u64>();
    header[148..156].copy_from_slice(format!("{checksum:06o}\0 ").as_bytes());
    archive.extend_from_slice(&header);
    archive.extend_from_slice(contents);
    archive.resize(archive.len() + ((512 - contents.len() % 512) % 512), 0);
}

pub mod tests {
    use std::path::{Path, PathBuf};

    use serde_json::json;

    use super::{ImageStorageLayout, PersistentVolumeStore, host_oci_platform};

    pub fn test_store(root: &Path) -> PersistentVolumeStore {
        PersistentVolumeStore::test_store_fixture(root)
    }

    #[cfg(target_os = "linux")]
    pub fn prepared_layout(digest: &str) -> ImageStorageLayout {
        ImageStorageLayout {
            digest: digest.to_owned(),
            release_identity: json!({"sourceCommit": "a".repeat(40), "releaseTag": null}),
            architecture: host_oci_platform().unwrap().1.into(),
            ..stored_layout()
        }
    }

    pub fn stored_layout() -> ImageStorageLayout {
        PersistentVolumeStore::stored_layout_fixture()
    }

    pub fn stored_association(
        store: &PersistentVolumeStore,
        storage_ref: &str,
        sandbox_id: &str,
        generation: u64,
    ) -> (PathBuf, PathBuf) {
        PersistentVolumeStore::stored_association_fixture(
            store,
            storage_ref,
            sandbox_id,
            generation,
        )
    }
}
