//! Private v1 physical address for an admitted Sandbox incarnation.
//!
//! The openkit.dev provider labels and private locator project the original
//! row. The locator never grants authority on its own.
//! See NanoHost Runtime And Transport, Sandbox Incarnation Map, and OpenShell
//! Gateway, Physical Sandbox Address.

use std::collections::HashMap;

use sha2::{Digest, Sha256};

use super::runtime_identity::canonical_v7;

/// The gateway is private to one Epoch. This scope is independent of OpenKit Workspaces.
pub const GATEWAY_WORKSPACE: &str = "default";
pub const INCARNATION_LABEL: &str = "openkit.dev/sbxi";
pub const EPOCH_LABEL: &str = "openkit.dev/hepoch";

/// A physical locator is never authority.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AddressError {
    Conflict,
    Unknown,
}

/// Scope bound to the authenticated epoch-local SDK connection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProviderScope<'a> {
    pub gateway: &'a str,
    pub workspace: &'a str,
    pub host_epoch: &'a str,
}

/// The adapter reads these fields from the incarnation owner. The owner must
/// include every overlapping or still-actionable row in this routing domain.
pub struct IncarnationRow<'a> {
    pub scope: ProviderScope<'a>,
    pub incarnation: &'a str,
    pub mapping_version: u8,
    pub create_intent: &'a str,
    pub native_id: Option<&'a str>,
    pub attachment_generation: u64,
    pub stopped: bool,
}

/// Borrows the owner's exclusive operation view for the whole provider call.
/// The incarnation owner holds the durable exclusion across an unknown outcome.
pub struct BoundAddress<'row, 'scope> {
    row: &'row IncarnationRow<'scope>,
    name: String,
}

impl<'row, 'scope> BoundAddress<'row, 'scope> {
    pub fn from_rows(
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
    pub fn observe_inventory(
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

    pub fn scope(&self) -> ProviderScope<'_> {
        self.row.scope
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    /// Returns the exact original identity for the scoped listing.
    pub fn incarnation(&self) -> &str {
        self.row.incarnation
    }

    /// Project reserved labels only from the original admitted create.
    pub fn create_labels(
        &self,
        intent: &str,
        labels: &mut HashMap<String, String>,
    ) -> Result<(), AddressError> {
        if self.row.stopped
            || self.row.native_id.is_some()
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
    pub fn observe(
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
    pub fn check_delete(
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

/// The Core-issued ID is the only Sandbox identity on commands and receipts.
pub fn is_incarnation(value: &str) -> bool {
    canonical_v7(value, "sbxi_")
}

/// Resolves only a Core-issued identity. A file export has no separate incarnationId.
pub fn command_address(input: &serde_json::Value) -> Option<(&str, String)> {
    let id = input["backendSessionId"].as_str()?;
    if input["sandboxId"].as_str() != Some(id)
        || input
            .get("incarnationId")
            .is_some_and(|value| value.as_str() != Some(id))
        || input["packageSnapshotId"]
            .as_str()
            .is_none_or(str::is_empty)
    {
        return None;
    }
    Some((id, sandbox_name(id).ok()?))
}

#[cfg_attr(not(test), allow(dead_code))]
fn backend_binding(id: &str, package: &str) -> String {
    let digest = format!("{:x}", Sha256::digest(package.as_bytes()));
    format!("{id}-{}", &digest[..16])
}

/// Host-only evidence carried by the original Create receipt and its live reply.
#[cfg_attr(not(test), allow(dead_code))]
pub fn receipt_binding(input: &serde_json::Value) -> Option<serde_json::Value> {
    let (id, locator) = command_address(input)?;
    if input["incarnationId"].as_str()? != id {
        return None;
    }
    let package = input["packageSnapshotId"].as_str()?;
    Some(serde_json::json!({
        "locator": locator,
        "backendSessionId": backend_binding(id, package),
        "mappingVersion": 1,
    }))
}

/// OpenShell Gateway, Physical Sandbox Address. The domain tag and all 41
/// canonical ASCII identity bytes precede truncation to the first 80 bits.
pub fn sandbox_name(incarnation: &str) -> Result<String, AddressError> {
    if !is_incarnation(incarnation) {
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
    fn receipt_projections_never_address_a_command() {
        let mut input = serde_json::json!({
            "incarnationId": VECTOR,
            "sandboxId": VECTOR,
            "backendSessionId": VECTOR,
            "packageSnapshotId": "snapshot_producer_pin",
        });
        let evidence = receipt_binding(&input).unwrap();
        assert_eq!(command_address(&input).unwrap().0, VECTOR);
        input["sandboxId"] = evidence["locator"].clone();
        assert!(command_address(&input).is_none());
        input["backendSessionId"] = evidence["backendSessionId"].clone();
        assert!(command_address(&input).is_none());
        input["sandboxId"] = serde_json::json!(VECTOR);
        assert!(command_address(&input).is_none());
    }

    #[test]
    fn upgrade_never_remaps_an_actionable_row_or_uses_a_foreign_label() {
        for index in [0, 1] {
            let mut rows = [row(VECTOR), row(SECOND)];
            rows[index].mapping_version = 2;
            assert!(matches!(
                BoundAddress::from_rows(SCOPE, &mut rows, VECTOR),
                Err(AddressError::Conflict)
            ));
        }
        let mut rows = [row(VECTOR)];
        let bound = BoundAddress::from_rows(SCOPE, &mut rows, VECTOR).unwrap();
        let mut labels = HashMap::new();
        bound.create_labels("original", &mut labels).unwrap();
        for key in [INCARNATION_LABEL, EPOCH_LABEL] {
            let mut changed = labels.clone();
            changed.remove(key);
            assert_eq!(
                bound.observe(SCOPE.workspace, bound.name(), "native", &changed),
                Err(AddressError::Conflict)
            );
            changed.insert(key.to_owned(), SECOND.to_owned());
            assert_eq!(
                bound.observe(SCOPE.workspace, bound.name(), "native", &changed),
                Err(AddressError::Conflict)
            );
        }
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
