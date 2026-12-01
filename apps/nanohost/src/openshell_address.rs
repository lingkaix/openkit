//! Private v1 physical address for an admitted Sandbox incarnation.
//!
//! The current serving wire carries an opaque v0.1 Sandbox locator. The v1
//! adapter stays staged until the incarnation owner supplies the guarded row.
//! See NanoHost Runtime And Transport, Sandbox Incarnation Map, and OpenShell
//! Gateway, Physical Sandbox Address.

use std::collections::HashMap;

use sha2::{Digest, Sha256};

pub(crate) const INCARNATION_LABEL: &str = "openkit.dev/sbxi";
pub(crate) const EPOCH_LABEL: &str = "openkit.dev/hepoch";
/// Frozen adapter mapping advertised by the actual provider bootstrap, never a negotiated version.
pub(crate) const PROVIDER_MAPPING_VERSION: u8 = 1;

/// Accepts the stock no-UUID path or an original nonzero hyphenated UUID without changing its spelling.
pub(crate) fn valid_provider_request_uuid(value: Option<&str>) -> bool {
    value.is_none_or(|value| {
        uuid::Uuid::parse_str(value).is_ok_and(|uuid| {
            !uuid.is_nil() && uuid.hyphenated().to_string().eq_ignore_ascii_case(value)
        })
    })
}

/// A physical locator is never authority.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AddressError {
    Conflict,
    Unknown,
}

/// Scope bound to the authenticated epoch-local SDK connection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ProviderScope<'a> {
    pub gateway: &'a str,
    pub workspace: &'a str,
    pub host_epoch: &'a str,
}

/// The adapter reads these fields from the incarnation owner. The owner must
/// include every overlapping or still-actionable row in this routing domain.
pub(crate) struct IncarnationRow<'a> {
    pub scope: ProviderScope<'a>,
    pub incarnation: &'a str,
    pub mapping_version: u8,
    pub create_intent: &'a str,
    pub native_id: Option<&'a str>,
    pub attachment_generation: u64,
    pub stopped: bool,
}

/// A borrowed recipient projection of A4's existing placement record, not a new record or grant.
/// The source shape is WorkerStoragePlacementRecord in NanoCore's worker-storage-binding-records.ts.
/// Transport authentication and lifecycle admission remain the carriage owner's responsibility.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)] // The product carriage remains staged until the paired A2 input is supplied.
pub(crate) struct OriginalPlacement<'a> {
    pub scope: ProviderScope<'a>,
    pub incarnation: &'a str,
    pub runtime_target: &'a str,
    pub storage_ref: &'a str,
    pub writer_generation: u64,
    pub address: &'a str,
    pub mapping_version: u8,
    pub create_attempt: &'a str,
    pub create_operation: &'a str,
    pub payload_digest: &'a str,
    pub principal_ref: &'a str,
    pub deadline: &'a str,
    pub request_uuid: Option<&'a str>,
    pub native_id: Option<&'a str>,
    pub release_proof_ref: Option<&'a str>,
}

#[allow(dead_code)] // Remove with the staged marker when the A2 product carriage calls this reader.
impl<'a> OriginalPlacement<'a> {
    /// Reads the existing Core record without choosing a transport field, route, default or current owner.
    /// Unknown additive content is ignored; required core members and v1 address consistency fail closed.
    /// This does not authenticate the payload/principal binding or qualify any receipt or release reference.
    ///
    /// # Errors
    ///
    /// Returns Conflict for a missing, malformed or unsupported core member.
    pub(crate) fn from_record(record: &'a serde_json::Value) -> Result<Self, AddressError> {
        let text = |key: &str| -> Result<&'a str, AddressError> {
            record
                .get(key)
                .and_then(serde_json::Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or(AddressError::Conflict)
        };
        let nullable = |key: &str| -> Result<Option<&'a str>, AddressError> {
            match record.get(key) {
                Some(serde_json::Value::Null) => Ok(None),
                Some(serde_json::Value::String(value)) if !value.is_empty() => Ok(Some(value)),
                _ => Err(AddressError::Conflict),
            }
        };
        let original = Self {
            scope: ProviderScope {
                gateway: text("providerGatewayRef")?,
                workspace: text("providerWorkspace")?,
                host_epoch: text("originHostEpochId")?,
            },
            incarnation: text("sandboxRuntimeId")?,
            runtime_target: text("runtimeTargetId")?,
            storage_ref: text("storageRef")?,
            writer_generation: record
                .get("writerGeneration")
                .and_then(serde_json::Value::as_u64)
                .filter(|generation| (1..=9_007_199_254_740_991).contains(generation))
                .ok_or(AddressError::Conflict)?,
            address: text("providerAddress")?,
            mapping_version: record
                .get("providerMappingVersion")
                .and_then(serde_json::Value::as_u64)
                .filter(|version| *version == 1)
                .ok_or(AddressError::Conflict)? as u8,
            create_attempt: text("createAttemptId")?,
            create_operation: text("createOperationId")?,
            payload_digest: text("createPayloadDigest")?,
            principal_ref: text("createPrincipalRef")?,
            deadline: text("createDeadline")?,
            request_uuid: nullable("providerRequestUuid")?,
            native_id: nullable("providerNativeId")?,
            release_proof_ref: nullable("releaseProofRef")?,
        };
        if record
            .get("schemaVersion")
            .and_then(serde_json::Value::as_u64)
            != Some(1)
            || !canonical_v7(original.scope.host_epoch, "hepoch_")
            || !canonical_v7(original.storage_ref, "wst_")
            || !canonical_v7(original.create_attempt, "attempt_")
            || sandbox_name(original.incarnation)? != original.address
            || original
                .payload_digest
                .strip_prefix("sha256:")
                .is_none_or(|digest| {
                    digest.len() != 64
                        || !digest
                            .bytes()
                            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
                })
            || original.deadline.parse::<prost_types::Timestamp>().is_err()
            || !valid_provider_request_uuid(original.request_uuid)
        {
            return Err(AddressError::Conflict);
        }
        Ok(original)
    }

    /// Projects only existing adapter facts; stopped must come explicitly from the admitted lifecycle owner.
    /// This conversion does not authenticate the record or qualify release, receipts or provider contact.
    pub(crate) fn incarnation_row(&self, stopped: bool) -> IncarnationRow<'a> {
        IncarnationRow {
            scope: self.scope,
            incarnation: self.incarnation,
            mapping_version: self.mapping_version,
            create_intent: self.create_operation,
            native_id: self.native_id,
            attachment_generation: self.writer_generation,
            stopped,
        }
    }
}

/// Borrows the owner's exclusive operation view for the whole provider call.
/// The incarnation owner holds the durable exclusion across an unknown outcome.
pub(crate) struct BoundAddress<'row, 'scope> {
    row: &'row IncarnationRow<'scope>,
    name: String,
}

impl<'row, 'scope> BoundAddress<'row, 'scope> {
    pub(crate) fn from_rows(
        scope: ProviderScope<'scope>,
        rows: &'row mut [IncarnationRow<'scope>],
        incarnation: &str,
    ) -> Result<Self, AddressError> {
        Self::bind(scope, rows, incarnation, sandbox_name)
    }

    fn bind(
        scope: ProviderScope<'scope>,
        rows: &'row [IncarnationRow<'scope>],
        incarnation: &str,
        name_for: impl Fn(&str) -> Result<String, AddressError>,
    ) -> Result<Self, AddressError> {
        let mut matches = rows.iter().filter(|row| row.incarnation == incarnation);
        let row = matches.next().ok_or(AddressError::Conflict)?;
        if matches.next().is_some()
            || row.scope != scope
            || row.mapping_version != 1
            || row.scope.gateway.is_empty()
            || row.scope.workspace.is_empty()
            || !canonical_v7(row.scope.host_epoch, "hepoch_")
            || row.create_intent.is_empty()
            || row.native_id.is_some_and(str::is_empty)
        {
            return Err(AddressError::Conflict);
        }
        let name = name_for(row.incarnation)?;
        for other in rows.iter().filter(|other| {
            other.incarnation != incarnation
                && other.scope.gateway == scope.gateway
                && other.scope.workspace == scope.workspace
        }) {
            if other.mapping_version != 1 || name_for(other.incarnation)? == name {
                return Err(AddressError::Conflict);
            }
        }
        Ok(Self { row, name })
    }

    /// Verifies one inventory object without issuing a mutation capability.
    pub(crate) fn observe_inventory(
        scope: ProviderScope<'scope>,
        rows: &'row [IncarnationRow<'scope>],
        observed: &openshell_sdk::SandboxRef,
    ) -> Result<(), AddressError> {
        let incarnation = observed
            .labels
            .get(INCARNATION_LABEL)
            .ok_or(AddressError::Conflict)?;
        let address = Self::bind(scope, rows, incarnation, sandbox_name)?;
        address.observe(
            &observed.workspace,
            &observed.name,
            &observed.id,
            &observed.labels,
        )
    }

    pub(crate) fn scope(&self) -> ProviderScope<'_> {
        self.row.scope
    }

    pub(crate) fn name(&self) -> &str {
        &self.name
    }

    /// Returns the original incarnation, not a name-addressed current occupant.
    pub(crate) fn incarnation(&self) -> &str {
        self.row.incarnation
    }

    /// Returns the original writer generation, never a current-occupant expectation.
    pub(crate) fn attachment_generation(&self) -> u64 {
        self.row.attachment_generation
    }

    /// Returns the original durable native binding, not a current SDK occupant.
    pub(crate) fn native_id(&self) -> Option<&str> {
        self.row.native_id
    }

    /// Projects the original request's labels; labels alone do not authorize a fresh mutation.
    pub(crate) fn create_labels(
        &self,
        intent: &str,
        labels: &mut HashMap<String, String>,
    ) -> Result<(), AddressError> {
        if self.row.stopped
            || self.row.create_intent != intent
            || labels.contains_key(INCARNATION_LABEL)
            || labels.contains_key(EPOCH_LABEL)
        {
            return Err(AddressError::Conflict);
        }
        labels.insert(INCARNATION_LABEL.into(), self.row.incarnation.into());
        labels.insert(EPOCH_LABEL.into(), self.row.scope.host_epoch.into());
        Ok(())
    }

    /// Verify reverse labels as evidence against the original authority.
    pub(crate) fn observe(
        &self,
        workspace: &str,
        name: &str,
        native_id: &str,
        labels: &HashMap<String, String>,
    ) -> Result<(), AddressError> {
        if workspace != self.row.scope.workspace
            || name != self.name
            || native_id.is_empty()
            || self
                .row
                .native_id
                .is_some_and(|expected| expected != native_id)
            || labels.get(INCARNATION_LABEL).map(String::as_str) != Some(self.row.incarnation)
            || labels.get(EPOCH_LABEL).map(String::as_str) != Some(self.row.scope.host_epoch)
        {
            return Err(AddressError::Conflict);
        }
        Ok(())
    }

    /// Delete consumes the original command's expectation after ingress closes.
    pub(crate) fn check_delete(
        &self,
        original_native_id: &str,
        original_attachment_generation: u64,
    ) -> Result<(), AddressError> {
        if !self.row.stopped
            || self.row.native_id != Some(original_native_id)
            || self.row.attachment_generation != original_attachment_generation
        {
            return Err(AddressError::Conflict);
        }
        Ok(())
    }
}

/// OpenShell Gateway, Physical Sandbox Address. The domain tag and all 41
/// canonical ASCII identity bytes precede truncation to the first 80 bits.
fn sandbox_name(incarnation: &str) -> Result<String, AddressError> {
    if !canonical_v7(incarnation, "sbxi_") {
        return Err(AddressError::Conflict);
    }
    const ALPHABET: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";
    let mut hash = Sha256::new();
    hash.update(b"openkit/openshell-sandbox-name/v1\0");
    hash.update(incarnation.as_bytes());
    let digest = hash.finalize();
    let mut name = String::from("nh-");
    for bytes in digest[..10].as_chunks::<5>().0 {
        let mut group: u64 = 0;
        for byte in bytes {
            group = (group << 8) | u64::from(*byte);
        }
        for shift in (0..8).rev() {
            name.push(char::from(ALPHABET[((group >> (shift * 5)) & 31) as usize]));
        }
    }
    Ok(name)
}

/// Protocol Identifiers And Enums, typed runtime identities.
fn canonical_v7(value: &str, prefix: &str) -> bool {
    let Some(uuid) = value.strip_prefix(prefix).map(str::as_bytes) else {
        return false;
    };
    uuid.len() == 36
        && uuid[14] == b'7'
        && matches!(uuid[19], b'8' | b'9' | b'a' | b'b')
        && uuid.iter().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                *byte == b'-'
            } else {
                matches!(byte, b'0'..=b'9' | b'a'..=b'f')
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    const VECTOR: &str = "sbxi_019af584-1234-7abc-8123-456789abcdef";
    const SECOND: &str = "sbxi_019af584-1234-7abc-8123-456789abcdee";
    const SCOPE: ProviderScope<'_> = ProviderScope {
        gateway: "lab-gateway",
        workspace: "default",
        host_epoch: "hepoch_019af584-8888-7abc-8123-456789abcdef",
    };

    fn row(incarnation: &'static str) -> IncarnationRow<'static> {
        IncarnationRow {
            scope: SCOPE,
            incarnation,
            mapping_version: 1,
            create_intent: "original",
            native_id: None,
            attachment_generation: 7,
            stopped: false,
        }
    }

    /// A decoder vector only; real admitted Native records are checked by app_replacement_tests.
    fn original_record() -> serde_json::Value {
        serde_json::json!({
            "schemaVersion": 1,
            "sandboxRuntimeId": VECTOR,
            "runtimeTargetId": "original-target",
            "originHostEpochId": SCOPE.host_epoch,
            "storageRef": "wst_019af584-1111-7abc-8123-456789abcdef",
            "writerGeneration": 7,
            "providerGatewayRef": "original-gateway",
            "providerWorkspace": "original-workspace",
            "providerAddress": "nh-keplbp5c6sa3ohuf",
            "providerMappingVersion": 1,
            "createAttemptId": "attempt_019af584-2222-7abc-8123-456789abcdef",
            "createOperationId": "original-operation",
            "createPayloadDigest": format!("sha256:{}", "a".repeat(64)),
            "createPrincipalRef": "original-principal",
            "createDeadline": "2026-11-16T14:30:00+05:30",
            "providerRequestUuid": "12345678-1234-4234-ABCD-123456789ABC",
            "providerNativeId": null,
            "releaseProofRef": null,
        })
    }

    /// Every retained fact survives projection; additive data cannot select a new scope or lifecycle.
    #[test]
    fn original_placement_preserves_complete_tuple_and_extensions() {
        let record = original_record();
        let digest = format!("sha256:{}", "a".repeat(64));
        let original = OriginalPlacement::from_record(&record).unwrap();
        assert_eq!(
            original,
            OriginalPlacement {
                scope: ProviderScope {
                    gateway: "original-gateway",
                    workspace: "original-workspace",
                    host_epoch: SCOPE.host_epoch
                },
                incarnation: VECTOR,
                runtime_target: "original-target",
                storage_ref: "wst_019af584-1111-7abc-8123-456789abcdef",
                writer_generation: 7,
                address: "nh-keplbp5c6sa3ohuf",
                mapping_version: 1,
                create_attempt: "attempt_019af584-2222-7abc-8123-456789abcdef",
                create_operation: "original-operation",
                payload_digest: &digest,
                principal_ref: "original-principal",
                deadline: "2026-11-16T14:30:00+05:30",
                request_uuid: Some("12345678-1234-4234-ABCD-123456789ABC"),
                native_id: None,
                release_proof_ref: None,
            }
        );
        let row = original.incarnation_row(true);
        assert_eq!(row.scope, original.scope);
        assert_eq!(row.incarnation, VECTOR);
        assert_eq!(row.mapping_version, 1);
        assert_eq!(row.create_intent, "original-operation");
        assert_eq!(row.native_id, None);
        assert_eq!(row.attachment_generation, 7);
        assert!(row.stopped);
        assert!(!original.incarnation_row(false).stopped);
        let mut extended = record.clone();
        extended["futureNote"] = serde_json::json!({"message":"non-authoritative extension"});
        assert_eq!(OriginalPlacement::from_record(&extended).unwrap(), original);
        let mut bound = record.clone();
        bound["providerNativeId"] = serde_json::json!("original-native-id");
        bound["providerRequestUuid"] = serde_json::Value::Null;
        bound["releaseProofRef"] = serde_json::json!("original-retirement-reference");
        let historical = OriginalPlacement::from_record(&bound).unwrap();
        assert_eq!(historical.native_id, Some("original-native-id"));
        assert_eq!(historical.request_uuid, None);
        assert_eq!(
            historical.release_proof_ref,
            Some("original-retirement-reference")
        );
    }

    /// Missing nullable members are not defaults; malformed or unknown required core facts fail closed.
    #[test]
    fn original_placement_refuses_missing_or_invalid_core_members() {
        let original = original_record();
        for key in original.as_object().unwrap().keys() {
            let mut missing = original.clone();
            missing.as_object_mut().unwrap().remove(key);
            assert_eq!(
                OriginalPlacement::from_record(&missing),
                Err(AddressError::Conflict),
                "missing {key} must not acquire a default"
            );
        }
        for (key, value) in [
            ("schemaVersion", serde_json::json!(2)),
            ("providerMappingVersion", serde_json::json!(2)),
            ("writerGeneration", serde_json::json!(0)),
            (
                "writerGeneration",
                serde_json::json!(9_007_199_254_740_992_u64),
            ),
            ("sandboxRuntimeId", serde_json::json!(VECTOR.to_uppercase())),
            (
                "originHostEpochId",
                serde_json::json!("hepoch-not-canonical"),
            ),
            ("storageRef", serde_json::json!("wst-not-canonical")),
            (
                "createAttemptId",
                serde_json::json!("attempt-not-canonical"),
            ),
            ("providerAddress", serde_json::json!("nh-aaaaaaaaaaaaaaaa")),
            ("providerGatewayRef", serde_json::json!("")),
            ("providerWorkspace", serde_json::json!("")),
            ("runtimeTargetId", serde_json::json!("")),
            ("createOperationId", serde_json::json!("")),
            (
                "createPayloadDigest",
                serde_json::json!("sha256:not-a-digest"),
            ),
            ("createPrincipalRef", serde_json::json!("")),
            ("createDeadline", serde_json::json!("not-a-deadline")),
            (
                "providerRequestUuid",
                serde_json::json!("00000000-0000-0000-0000-000000000000"),
            ),
            (
                "providerRequestUuid",
                serde_json::json!("12345678123442348234123456789abc"),
            ),
            ("providerNativeId", serde_json::json!("")),
            ("releaseProofRef", serde_json::json!(false)),
        ] {
            let mut invalid = original.clone();
            invalid[key] = value;
            assert_eq!(
                OriginalPlacement::from_record(&invalid),
                Err(AddressError::Conflict),
                "invalid {key} must fail closed"
            );
        }
    }

    #[test]
    fn maps_the_fixed_vector_and_refuses_noncanonical_input() {
        assert_eq!(sandbox_name(VECTOR).unwrap(), "nh-keplbp5c6sa3ohuf");
        assert_eq!(
            sandbox_name(&VECTOR.to_ascii_uppercase()),
            Err(AddressError::Conflict)
        );
        assert_eq!(
            sandbox_name(&VECTOR.replace("-7abc-", "-4abc-")),
            Err(AddressError::Conflict)
        );
    }

    #[test]
    fn a_forced_prefix_collision_refuses_before_native_dispatch() {
        let predecessor_epoch = "hepoch_019af584-9999-7abc-8123-456789abcdef";
        for (epoch, stopped, native_id) in [
            (SCOPE.host_epoch, false, None),
            (predecessor_epoch, false, Some("foreign-native")),
            (predecessor_epoch, true, Some("foreign-native")),
        ] {
            let mut rows = [row(VECTOR), row(SECOND)];
            // Exclusion starts before create and survives stop and epoch change.
            rows[1].scope.host_epoch = epoch;
            rows[1].stopped = stopped;
            rows[1].native_id = native_id;
            let mapped = std::cell::RefCell::new(Vec::new());
            let mut calls = 0;
            let result = BoundAddress::bind(SCOPE, &rows, VECTOR, |incarnation| {
                mapped.borrow_mut().push(incarnation.to_owned());
                Ok("nh-keplbp5c6sa3ohuf".into())
            })
            .map(|_| calls += 1);
            assert_eq!(result, Err(AddressError::Conflict));
            assert_eq!(
                calls, 0,
                "a collision must not produce a dispatch capability"
            );
            assert_eq!(
                mapped
                    .into_inner()
                    .into_iter()
                    .collect::<std::collections::HashSet<_>>(),
                [VECTOR.to_owned(), SECOND.to_owned()].into_iter().collect(),
                "no salt or replacement ID"
            );
        }
    }

    #[test]
    fn stale_scope_label_native_id_and_delete_expectations_refuse() {
        let mut rows = [row(VECTOR)];
        {
            let bound = BoundAddress::from_rows(SCOPE, &mut rows, VECTOR).unwrap();
            let mut labels = HashMap::new();
            assert_eq!(
                bound.create_labels("different", &mut labels),
                Err(AddressError::Conflict)
            );
            bound.create_labels("original", &mut labels).unwrap();
            assert_eq!(labels[INCARNATION_LABEL].len(), 41);
            assert_eq!(labels[EPOCH_LABEL].len(), 43);
            assert_eq!(
                bound.observe("other", bound.name(), "first", &labels),
                Err(AddressError::Conflict)
            );
            assert!(
                bound
                    .observe("default", bound.name(), "first", &labels)
                    .is_ok()
            );
        }
        rows[0].native_id = Some("successor");
        rows[0].stopped = true;
        let bound = BoundAddress::from_rows(SCOPE, &mut rows, VECTOR).unwrap();
        let labels = HashMap::from([
            (EPOCH_LABEL.into(), SCOPE.host_epoch.into()),
            (INCARNATION_LABEL.into(), VECTOR.into()),
        ]);
        assert_eq!(
            bound.observe("default", bound.name(), "predecessor", &labels),
            Err(AddressError::Conflict)
        );
        let mut wrong = labels;
        wrong.insert(INCARNATION_LABEL.into(), SECOND.into());
        assert_eq!(
            bound.observe("default", bound.name(), "successor", &wrong),
            Err(AddressError::Conflict)
        );
        assert_eq!(
            bound.check_delete("predecessor", 7),
            Err(AddressError::Conflict)
        );
        assert_eq!(
            bound.check_delete("successor", 6),
            Err(AddressError::Conflict)
        );
        assert!(bound.check_delete("successor", 7).is_ok());
        assert_eq!(
            bound.create_labels("original", &mut wrong),
            Err(AddressError::Conflict)
        );
    }
}
