//! Test-only fixtures for `durable_store::persistent_volume`.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde_json::{Value, json};

static FIXTURE_PREPARED_LAYOUTS: OnceLock<Mutex<BTreeMap<(PathBuf, String), ImageStorageLayout>>> =
    OnceLock::new();

use crate::contract::{
    StorageAttachmentRequest, VolumeMount, validate_digest, validate_opaque_ref,
};

use super::{
    ImageStorageLayout, PersistentVolumeStore, StoredAttachment, StoredTarget,
    filesystem_capacity, parse_image_inspect, path_present_nofollow,
    validate_attachment_request, verify_private_directory, verify_volume_directory,
};

impl PersistentVolumeStore {
    pub(crate) fn set_fixture_prepared_layout(&self, layout: ImageStorageLayout) {
        let map = FIXTURE_PREPARED_LAYOUTS.get_or_init(|| Mutex::new(BTreeMap::new()));
        map.lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert((self.root.clone(), layout.image_digest.clone()), layout);
    }

    pub(super) fn fixture_prepared_layout(&self, digest: &str) -> Option<ImageStorageLayout> {
        let map = FIXTURE_PREPARED_LAYOUTS.get_or_init(|| Mutex::new(BTreeMap::new()));
        map.lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&(self.root.clone(), digest.to_owned()))
            .cloned()
    }

    pub(crate) fn open_for_test(root: PathBuf, docker_socket: PathBuf) -> Self {
        Self::open_at(root, docker_socket, unsafe { libc::geteuid() })
            .expect("open test persistent volume store")
    }

    pub(crate) fn inspect_image(&self, digest: &str) -> Result<ImageStorageLayout, &'static str> {
        validate_digest(digest)?;
        let output = self.docker_output(&["image", "inspect", "--format", "{{json .}}", digest])?;
        parse_image_inspect(digest, &output)
    }

    pub(crate) fn attach(
        &mut self,
        sandbox_id: &str,
        request: &StorageAttachmentRequest,
        layout: &ImageStorageLayout,
    ) -> Result<Vec<VolumeMount>, &'static str> {
        validate_attachment_request(sandbox_id, request, layout)?;
        verify_private_directory(&self.root, self.owner_uid)
            .map_err(|_| "persistent volume root identity invalid")?;
        let association = self.association_path(&request.storage_ref);
        if path_present_nofollow(&self.purging_path(&request.storage_ref))
            .map_err(|_| "persistent storage purge lookup unavailable")?
        {
            return Err("persistent storage purge outcome unknown");
        }
        let previous = path_present_nofollow(&association)
            .map_err(|_| "persistent storage association lookup unavailable")?
            .then(|| self.read_metadata(&association))
            .transpose()?;
        let (available_bytes, _) = filesystem_capacity(&self.root)
            .map_err(|_| "persistent storage capacity unavailable")?;
        if available_bytes == 0 {
            return Err("persistent storage capacity unavailable");
        }
        if let Some(metadata) = &previous {
            if metadata.storage_ref != request.storage_ref
                || metadata.scope_digest != request.scope_digest
                || metadata.uid != layout.uid
                || metadata.gid != layout.gid
                || metadata.family != layout.family
                || metadata.version != layout.version
                || metadata.os != layout.os
                || metadata.architecture != layout.architecture
                || metadata.state == "unknown"
                || (metadata.attachment.is_none()
                    && request.attachment_generation <= metadata.attachment_generation)
                || metadata.attachment.as_ref().is_some_and(|attachment| {
                    attachment.generation != request.attachment_generation
                        || attachment.sandbox_id != sandbox_id
                        || metadata.layout_digest != request.layout_digest
                })
            {
                return Err("persistent storage identity conflict");
            }
            for target in &metadata.targets {
                if !target.initialized {
                    return Err("persistent storage initialization incomplete");
                }
                verify_volume_directory(
                    &self.volume_path(&association, &target.volume_ref),
                    metadata.uid,
                    metadata.gid,
                )
                .map_err(|_| "persistent storage target unavailable")?;
            }
            if request.targets.iter().any(|binding| {
                metadata.targets.iter().any(|stored| {
                    (stored.target == binding.target) != (stored.volume_ref == binding.volume_ref)
                })
            }) {
                return Err("persistent storage target identity conflict");
            }
        }
        let mut metadata = match previous {
            Some(metadata) => metadata,
            None => self.create_association(&association, request, layout)?,
        };
        metadata.layout_digest = request.layout_digest.clone();
        metadata.attachment_generation = request.attachment_generation;
        for binding in &request.targets {
            if metadata
                .targets
                .iter()
                .any(|stored| stored.target == binding.target)
            {
                continue;
            }
            metadata.state = "initializing".to_string();
            metadata.targets.push(StoredTarget {
                extensions: serde_json::Map::new(),
                target: binding.target.clone(),
                volume_ref: binding.volume_ref.clone(),
                initialized: false,
            });
            metadata
                .targets
                .sort_by(|left, right| left.target.cmp(&right.target));
            self.write_metadata(&association, &metadata)?;
            self.seed_target(
                &association,
                &layout.digest,
                binding,
                layout.uid,
                layout.gid,
            )?;
            metadata
                .targets
                .iter_mut()
                .find(|stored| stored.target == binding.target)
                .expect("new target retained")
                .initialized = true;
            self.write_metadata(&association, &metadata)?;
        }
        metadata.state = "attached".to_string();
        metadata.attachment = Some(StoredAttachment {
            extensions: metadata
                .attachment
                .as_ref()
                .map(|attachment| attachment.extensions.clone())
                .unwrap_or_default(),
            generation: request.attachment_generation,
            sandbox_id: sandbox_id.to_string(),
        });
        self.write_metadata(&association, &metadata)?;
        request
            .targets
            .iter()
            .map(|binding| {
                let source = self.volume_path(&association, &binding.volume_ref);
                verify_volume_directory(&source, layout.uid, layout.gid)
                    .map_err(|_| "persistent storage target unavailable")?;
                Ok(VolumeMount {
                    source,
                    target: binding.target.clone(),
                })
            })
            .collect()
    }

    pub(crate) fn purge(&mut self, storage_ref: &str, expected_generation: u64) -> Value {
        if validate_opaque_ref(storage_ref).is_err() || expected_generation == 0 {
            return json!({"storageRef": storage_ref, "state": "retained"});
        }
        let state = self
            .purge_detached_association(storage_ref, expected_generation)
            .unwrap_or("unknown");
        json!({"storageRef": storage_ref, "state": state})
    }

    pub(crate) fn test_store_fixture(root: &Path) -> Self {
        super::tests::test_store(root)
    }

    pub(crate) fn stored_layout_fixture() -> ImageStorageLayout {
        super::tests::stored_layout()
    }

    pub(crate) fn stored_association_fixture(
        store: &Self,
        storage_ref: &str,
        sandbox_id: &str,
        generation: u64,
    ) -> (PathBuf, PathBuf) {
        super::tests::stored_association(store, storage_ref, sandbox_id, generation)
    }
}
