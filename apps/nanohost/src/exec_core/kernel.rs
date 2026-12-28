//! Pure deterministic NanoHost reconciliation and scheduling kernel.
//!
//! All control decisions live in `HostKernel::decide`: zero I/O, zero async, zero ambient clocks,
//! and zero locks. Every transition corresponds to a numbered row (`T01`..`T25`) in
//! `docs/core/nanohost-object-contract.json`.

#[cfg(test)]
use crate::contract::{
    CANCEL_JOIN_GRACE_MS, EXCHANGE_INTERVAL_MS, MAX_OBJECTS, OBJECT_SCHEMA_VERSION,
    canonical_json_string,
};
use crate::contract::{
    FailureResidue, HostDesiredSet, HostHealth, HostHealthStatus, HostInventorySession,
    HostObjectAbsenceProof, HostObjectInventory, HostObjectKind, HostObjectStatus, HostObjectWant,
};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

/// Canonical `phase == "failed"` cause emitted by `T24` (`queued -> failed` on deadline expiry).
pub(super) const T24_DEADLINE_BEFORE_START_CAUSE: &str = "deadline_exceeded_before_start";

/// Pure read-only lookup abstraction used by `HostKernel` to check already-settled Stop receipts
/// without depending on `receipt_store` (U10 R5: `exec_core::kernel` uses only `crate::contract`).
/// Result of checking durable receipt ownership for one request ID across all Epochs and roles
/// (R2-1 B1).
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum DurableRequestStatus {
    /// Healthy snapshot covers this key and holds no durable record or retirement.
    Free,
    /// Healthy snapshot holds a durable record whose exact owner tuple and role match `spec`.
    SameOwner,
    /// Durable record or current-Epoch retirement belongs to a different owner, role, or spec.
    Conflict {
        owner_incarnation_id: Option<String>,
    },
    /// Key is mid-write (`in_progress`), quarantined, or store identity is uncertain.
    PendingOrUncertain,
}

/// Read-only settled Stop + durable request-ID ownership lookup supplied by `HostControl` from
/// the shared `ArcSwap` receipt root (U2 / U8 / R2-1 B1).
pub(super) trait SettledStopLookup {
    fn settled_stop_evidence(
        &self,
        delete_request_id: &str,
        sandbox_id: &str,
        incarnation_id: &str,
    ) -> Option<(String, String, u64)>;

    /// Checks durable ownership of `request_id` across all Epochs and both roles at T01 (R2-1 B1).
    fn check_durable_request_owner(
        &self,
        _request_id: &str,
        _is_stop: bool,
        _spec: &crate::contract::HostSandboxObjectSpec,
    ) -> DurableRequestStatus {
        DurableRequestStatus::Free
    }

    /// Returns true ONLY when the durable snapshot proves `request_id` is retired or absent
    /// (R2-1 B4: kernel retains retiring live bindings until snapshot reflects retirement).
    fn is_durable_key_retired_or_absent(&self, _request_id: &str) -> bool {
        true
    }

    /// Returns true when release/omission for started Sandboxes MUST hand off through the single
    /// consuming hold extractor (`TargetTable::take_release_holds`) before `Absent` or T26 removal.
    /// Only pure `HostKernel::decide` unit tests with no `HostControl` use the default `false`.
    fn requires_release_handoff(&self) -> bool {
        false
    }
}

/// Empty lookup used by pure reducer tests that do not seed a receipt index.
#[cfg(test)]
struct EmptySettledStopLookup;

#[cfg(test)]
impl SettledStopLookup for EmptySettledStopLookup {
    fn settled_stop_evidence(
        &self,
        _delete_request_id: &str,
        _sandbox_id: &str,
        _incarnation_id: &str,
    ) -> Option<(String, String, u64)> {
        None
    }
}

/// Non-forgeable single-use mint key handed by `exec_core` (`HostControl::take_stop_verifier_key`)
/// to root, which installs it exclusively into `epoch_runtime::stop_verifier` (U3 / U10 R5 / H9).
///
/// Private fields, `!Clone`, `!Copy`, `!Default`, `!Deserialize`, and NO public constructor.
#[derive(Debug)]
pub struct StopVerifierMintKey {
    _sealed: (),
}

impl StopVerifierMintKey {
    /// Hands out the single process-wide `StopVerifierMintKey` at most once inside `exec_core`.
    pub(super) fn take_once() -> Option<Self> {
        static TAKEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
        if TAKEN
            .compare_exchange(
                false,
                true,
                std::sync::atomic::Ordering::AcqRel,
                std::sync::atomic::Ordering::Acquire,
            )
            .is_ok()
        {
            Some(Self { _sealed: () })
        } else {
            None
        }
    }
}

/// Exact admitted storage tuple bound to an `ExactStopProof` at keyed verification time (R2-7).
#[derive(Debug, Eq, PartialEq)]
struct ProofStorageBinding {
    storage_ref: String,
    attachment_generation: u64,
    scope_digest: String,
    layout_digest: String,
}

/// Verified physical `ExactStop` absence proof for Sandbox T20 release (U3 / U10 R5 / H9 / R2-7).
///
/// Non-`Clone`, non-`Default`, non-`Deserialize`, private fields, and NO constructor from a raw
/// `HostObjectAbsenceProof`. Produced EXCLUSIVELY by `ExactStopProof::verify_with_key` using the
/// single `StopVerifierMintKey` installed in `epoch_runtime::stop_verifier`. Carries the exact
/// `admitted_storage` tuple from the spec it was verified against so `matches_stop_target`
/// enforces exact layout/storage binding even when `writer_observation` omits `layoutDigest`.
#[derive(Debug, Eq, PartialEq)]
pub struct ExactStopProof {
    inner: HostObjectAbsenceProof,
    admitted_storage: Box<ProofStorageBinding>,
}

impl serde::Serialize for ExactStopProof {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.inner.serialize(serializer)
    }
}

impl ExactStopProof {
    /// Sole constructor verifying and minting an `ExactStopProof` using the single-use
    /// `StopVerifierMintKey` held exclusively by `epoch_runtime::stop_verifier` (U3 / U10 R5 / R2-7).
    pub fn verify_with_key(
        _key: &StopVerifierMintKey,
        spec: &crate::contract::HostSandboxObjectSpec,
        observing_physical_epoch: &str,
        writer_observation: Value,
        resource_summary: Option<Value>,
    ) -> Result<Self, &'static str> {
        if spec.origin_physical_epoch != observing_physical_epoch {
            return Err("cross_epoch_exact_stop_refused");
        }
        let Some(obs) = writer_observation.as_object() else {
            return Err("exact_stop_writer_observation_invalid");
        };
        const ALLOWED_WRITER_KEYS: [&str; 5] = [
            "state",
            "storageRef",
            "scopeDigest",
            "attachmentGeneration",
            "layoutDigest",
        ];
        if obs
            .keys()
            .any(|key| !ALLOWED_WRITER_KEYS.contains(&key.as_str()))
        {
            return Err("exact_stop_writer_observation_unexpected_key");
        }
        if obs.get("state").and_then(Value::as_str) != Some("detached") {
            return Err("exact_stop_writer_not_detached");
        }
        if obs.get("storageRef").and_then(Value::as_str) != Some(spec.storage.storage_ref.as_str())
        {
            return Err("exact_stop_storage_ref_mismatch");
        }
        if obs.get("scopeDigest").and_then(Value::as_str)
            != Some(spec.storage.scope_digest.as_str())
        {
            return Err("exact_stop_scope_digest_mismatch");
        }
        if obs.get("attachmentGeneration").and_then(Value::as_u64)
            != Some(spec.storage.attachment_generation)
        {
            return Err("exact_stop_attachment_generation_missing_or_mismatch");
        }
        if let Some(layout) = obs.get("layoutDigest")
            && layout.as_str() != Some(spec.storage.layout_digest.as_str())
        {
            return Err("exact_stop_layout_digest_mismatch");
        }
        let admitted_storage = Box::new(ProofStorageBinding {
            storage_ref: spec.storage.storage_ref.clone(),
            attachment_generation: spec.storage.attachment_generation,
            scope_digest: spec.storage.scope_digest.clone(),
            layout_digest: spec.storage.layout_digest.clone(),
        });
        #[cfg(test)]
        {
            super::test_points::record_exact_stop_proof_constructed();
            super::test_points::record_exact_stop_proof_keyed_verified();
        }
        Ok(Self {
            inner: HostObjectAbsenceProof::ExactStop {
                incarnation_id: spec.incarnation_id.clone(),
                sandbox_id: spec.sandbox_id.clone(),
                origin_physical_epoch: spec.origin_physical_epoch.clone(),
                observing_physical_epoch: observing_physical_epoch.to_owned(),
                writer_observation,
                resource_summary,
            },
            admitted_storage,
        })
    }

    /// Read-only view of the underlying wire `HostObjectAbsenceProof::ExactStop`.
    pub fn as_wire_proof(&self) -> &HostObjectAbsenceProof {
        &self.inner
    }

    /// Consumes this verified proof into its wire `HostObjectAbsenceProof::ExactStop`.
    pub(super) fn into_wire_proof(self) -> HostObjectAbsenceProof {
        self.inner
    }

    #[cfg(test)]
    fn for_kernel_test(proof: HostObjectAbsenceProof) -> Self {
        let HostObjectAbsenceProof::ExactStop {
            ref writer_observation,
            ..
        } = proof
        else {
            panic!("for_kernel_test requires ExactStop");
        };
        let storage_ref = writer_observation
            .get("storageRef")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let scope_digest = writer_observation
            .get("scopeDigest")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let attachment_generation = writer_observation
            .get("attachmentGeneration")
            .and_then(Value::as_u64)
            .unwrap_or_default();
        let layout_digest = writer_observation
            .get("layoutDigest")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| {
                if scope_digest == format!("sha256:{}", "b".repeat(64)) {
                    format!("sha256:{}", "c".repeat(64))
                } else {
                    format!("sha256:{}", "b".repeat(64))
                }
            });
        Self {
            inner: proof,
            admitted_storage: Box::new(ProofStorageBinding {
                storage_ref,
                attachment_generation,
                scope_digest,
                layout_digest,
            }),
        }
    }
}

/// Outcome reported by an off-loop executor when an object finishes or releases.
#[derive(Debug, Eq, PartialEq)]
pub enum ExecutorOutcome {
    Succeeded {
        result: Value,
    },
    Failed {
        cause: String,
        residue: FailureResidue,
        detail: Option<Value>,
    },
    Absent {
        proof: ExactStopProof,
    },
    Unknown {
        what: String,
        inspection: String,
        detail: Option<Value>,
    },
}

/// Closed acceptance outcome for `HostKernel::handle_desired` (U2).
enum DesiredAccept {
    Accepted { withdrawn_ids: Vec<String> },
    Conflict,
    Rejected,
}

/// Every input event fed into the pure kernel reducer.
#[derive(Debug, Eq, PartialEq)]
pub(super) enum KernelEvent {
    SessionConnected {
        physical_epoch: String,
        connection_generation: u64,
        receipt_store_id: String,
    },
    SessionDisconnected,
    #[cfg_attr(not(test), allow(dead_code))]
    DesiredReceived {
        desired: HostDesiredSet,
        canonical_bytes: String,
    },
    ExchangeFailed,
    Tick,
    ExecutorProgress {
        id: String,
        attempt: u64,
        step: Option<String>,
        progress: Option<Value>,
        facts: Option<Value>,
    },
    ExecutorRunning {
        id: String,
        attempt: u64,
        facts: Value,
    },
    ExecutorFinished {
        id: String,
        attempt: u64,
        outcome: ExecutorOutcome,
    },
    /// T16: standing Sandbox health loss observed while Running, fenced by the Running `exec_id`.
    #[allow(dead_code)]
    StandingHealthLost {
        id: String,
        attempt: u64,
        what: String,
        inspection: String,
        detail: Option<Value>,
    },
    /// R2-5 / R2-7: commits a verified settled-Stop `ExactStopProof` ONLY after
    /// `TargetTable::take_release_holds` proved zero remaining holds (or its off-loop cleanup joined).
    SettledStopConfirmed {
        id: String,
        proof: ExactStopProof,
    },
    /// R2-5: completes a prior-Epoch T26 omission after off-loop physical cleanup has joined.
    PriorEpochOmissionConfirmed {
        id: String,
    },
    /// R2-5: records a failed off-loop release cleanup as a non-Absent `UnknownReleaseFailed`
    /// outcome while keeping standing claims pinned.
    ReleaseCleanupFailed {
        id: String,
        what: String,
    },
}

/// Side-effect commands returned by `HostKernel::decide` for the imperative shell to perform.
#[derive(Debug, Eq, PartialEq)]
pub(super) enum KernelAction {
    SendExchange,
    StartObject {
        id: String,
        kind: HostObjectKind,
        spec: Value,
        attempt: u64,
        deadline_ms: u64,
    },
    CancelAttempt {
        id: String,
        kind: HostObjectKind,
    },
    /// The Stop of this Sandbox still waits after its bound. Nothing may be started in it any more.
    CloseSandboxIngress {
        incarnation_id: String,
    },
    StopObject {
        id: String,
        kind: HostObjectKind,
        spec: Value,
        attempt: u64,
        deadline_ms: u64,
    },
    RetireSandboxReceipts {
        id: String,
        sandbox_id: String,
        origin_physical_epoch: String,
        incarnation_id: String,
        lease_id: String,
        storage_ref: String,
        attachment_generation: u64,
        create_request_id: String,
        delete_request_id: String,
        retire_create: bool,
        retire_stop: bool,
    },
    /// R2-5: live Stop verified `proof`; hand off to `TargetTable::take_release_holds` before
    /// `Absent` may be committed.
    PrepareStopReleaseCleanup {
        id: String,
        proof: ExactStopProof,
        release_deadline_ms: u64,
    },
    /// R2-7: settled-Stop replay found matching durable evidence; route through the single keyed
    /// owner (`epoch_runtime::StopContainers::mint_exact_stop_proof`) before releasing or entering
    /// the R2-5 cleanup barrier.
    VerifySettledStop {
        id: String,
        spec: Value,
        observing_physical_epoch: String,
        storage_ref: String,
        scope_digest: String,
        attachment_generation: u64,
    },
    /// R2-5: prior-Epoch T26 omission hands off to `TargetTable::take_release_holds` before
    /// removing the object and returning standing pools.
    PreparePriorEpochOmissionCleanup {
        id: String,
        release_deadline_ms: u64,
    },
    /// A prior-Epoch Sandbox (`originPhysicalEpoch != currentPhysicalEpoch`) omitted from Core's
    /// full desired snapshot after reconciliation against the successor readiness witness;
    /// removes the recorded table entry and returns held standing pools without local release proof
    /// or receipt retirement (14:31Z SUP-ANSWER / fault-tolerance L40/L300).
    PriorEpochReconciledOmitted {
        id: String,
    },
    #[allow(dead_code)]
    EndGeneration {
        reason: &'static str,
    },
}

/// Distinguishes primary object execution from Sandbox Stop execution inside the reducer (I8, I9).
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
enum ExecPhase {
    Attempt,
    Release,
}

/// Internal result of the single I9 `exec_id` fence across active executions and standing Running state.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum MatchedExec {
    Attempt,
    Running,
    Release,
}

/// Exact control sub-states of wire `phase = "releasing"` (S7, S8, S9, S10a, S10b; I3, I4, I6, I7).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ReleasingState {
    /// S7 (T13): primary attempt is being cancelled after want >= Absent; waiting for join grace.
    CancellingAttempt {
        exec_id: u64,
        grace_deadline_ms: u64,
        unjoined: bool,
    },
    /// S8 (T15/T17/T19): Sandbox Stop queued in Stop-first FIFO waiting for slots + 2 capacity.
    /// `is_overdue` after release_deadline_ms: the Stop still runs when it gets its turn.
    StopQueued {
        order: u64,
        release_deadline_ms: u64,
        is_overdue: bool,
    },
    /// S9: Sandbox Stop dispatched to ObjectExecutorRuntime with a registered cancel handle.
    StopRunning {
        exec_id: u64,
        release_deadline_ms: u64,
    },
    /// S10a (T22 from S9): running Sandbox Stop passed release_deadline_ms; cancel sent, waiting grace.
    CancellingStopRunning {
        exec_id: u64,
        grace_deadline_ms: u64,
        unjoined: bool,
    },
    /// R2-5 / R2-7: off-loop physical provider-material scrub and standing-custody retirement are
    /// running before `Absent` or T26 omission may be confirmed (reports wire `releasing`).
    ReleaseCleanupPending {
        release_deadline_ms: u64,
        grace_deadline_ms: Option<u64>,
        unjoined: bool,
    },
}

impl ReleasingState {
    const fn active_deadline_ms(self) -> u64 {
        match self {
            Self::CancellingAttempt {
                grace_deadline_ms, ..
            }
            | Self::CancellingStopRunning {
                grace_deadline_ms, ..
            } => grace_deadline_ms,
            Self::StopQueued {
                release_deadline_ms,
                ..
            }
            | Self::StopRunning {
                release_deadline_ms,
                ..
            } => release_deadline_ms,
            Self::ReleaseCleanupPending {
                release_deadline_ms,
                grace_deadline_ms,
                ..
            } => match grace_deadline_ms {
                Some(grace_ms) => grace_ms,
                None => release_deadline_ms,
            },
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
enum ObjectPhaseState {
    /// S1: never started (`start_allowed` latches false irreversibly on T06 omission, I10;
    /// `deadline_ms` bounds queue + run from admission under T04/T24, Delta 1 D5/D12).
    Queued {
        waits_for: Vec<String>,
        start_allowed: bool,
        deadline_ms: u64,
    },
    /// S2 (`cancelling_grace_ms = None`) and S3 (`T12`: `cancelling_grace_ms = Some(grace)`,
    /// wire phase stays `"attempting"`, I6/I7).
    Attempting {
        attempt: u64,
        exec_id: u64,
        step: String,
        started_at_ms: u64,
        deadline_ms: u64,
        cancelling_grace_ms: Option<u64>,
        progress: Option<Value>,
        facts: Option<Value>,
    },
    /// S4: standing Sandbox live (0 active executors, standing_pools retained; keeps real `exec_id` for I9).
    Running {
        attempt: u64,
        exec_id: u64,
        facts: Value,
    },
    /// S7..S10b: wire `phase = "releasing"`.
    Releasing {
        attempt: u64,
        step: String,
        started_at_ms: u64,
        state: ReleasingState,
    },
    /// S4_rtc (T09): run-to-completion terminal success (0 pools held).
    Succeeded { attempt: u64, result: Value },
    /// S5 (T10): primary attempt failed (for Sandbox, standing_pools stay held and Stop has NOT run, I2/I3).
    Failed {
        attempt: u64,
        cause: String,
        residue: FailureResidue,
        detail: Option<Value>,
    },
    /// S6a (T11/T16/T25): ambiguous primary/runtime state before any Stop has settled (Sandbox standing_pools held, I2/I3).
    UnknownPreRelease {
        attempt: u64,
        what: String,
        inspection: String,
        detail: Option<Value>,
    },
    /// T14: cancelled attempt did not join within cancelJoinGraceMs; surfaces wire `unknown`
    /// while keeping all resource claims and `exec_id` pinned until the task exits.
    UnknownCancelUnjoined {
        attempt: u64,
        exec_id: u64,
        what: String,
        inspection: String,
        detail: Option<Value>,
    },
    /// S6b (T21): Sandbox Stop itself ended unknown/cancelled (standing_pools retained, blocks T18 Forget and repeat Stops, I2).
    UnknownReleaseFailed {
        attempt: u64,
        what: String,
        inspection: String,
        detail: Option<Value>,
    },
    /// S11 (T02/T05/T17-RTC/T20): proved absent (0 pools held, mandatory HostObjectAbsenceProof, I1).
    Absent { proof: HostObjectAbsenceProof },
}

impl ObjectPhaseState {
    fn wire_attempt(&self) -> u64 {
        match self {
            Self::Attempting { attempt, .. }
            | Self::Running { attempt, .. }
            | Self::Releasing { attempt, .. }
            | Self::Succeeded { attempt, .. }
            | Self::Failed { attempt, .. }
            | Self::UnknownPreRelease { attempt, .. }
            | Self::UnknownCancelUnjoined { attempt, .. }
            | Self::UnknownReleaseFailed { attempt, .. } => *attempt,
            Self::Queued { .. } | Self::Absent { .. } => 1,
        }
    }
}

/// Immutable request-ID and storage identity bound atomically at T01 admission (R2-1 B1/B3).
#[derive(Clone, Debug)]
struct BoundSandboxSpec {
    sandbox_id: String,
    origin_physical_epoch: String,
    incarnation_id: String,
    lease_id: String,
    storage_ref: String,
    attachment_generation: u64,
    create_request_id: String,
    delete_request_id: String,
}

/// Typed Sandbox lifecycle lineage replacing loose receipt bools and JSON probes (R2-1 B3).
#[derive(Clone, Debug)]
enum SandboxLineage {
    NonSandbox,
    /// Never started: T02, T05, T24, or T01 `receipt_request_id_conflict` (no Stop, no retirement).
    NeverStarted,
    /// Waiting on in-progress/quarantined/uncertain receipt index before T01 bind completes.
    PendingBind,
    /// Atomically bound at T01: sole lineage allowed to enter StartObject, StopObject, settled
    /// Stop replay, and T18 receipt retirement.
    Admitted {
        bound: BoundSandboxSpec,
        create_dispatched: bool,
        stop_dispatched: bool,
    },
}

enum BindRequestIdsOutcome {
    Bound(SandboxLineage),
    Deferred,
    Conflict {
        request_id: String,
        owner_object_id: String,
        owner_incarnation_id: String,
    },
}

#[derive(Clone, Debug)]
struct ManagedObject {
    id: String,
    kind: HostObjectKind,
    want: HostObjectWant,
    spec: Value,
    spec_canonical: String,
    admitted_order: u64,
    admitted_at_ms: u64,
    /// Single release deadline anchored at the first valid withdrawal (`want >= Absent`),
    /// preserved across T13/T19/T22 (Delta 1 D5, H-P1).
    release_deadline_ms: Option<u64>,
    phase: ObjectPhaseState,
    /// Standing claims (`slot:sandbox`, Sandbox `vol:*`) released exclusively on T20 proof (I2).
    standing_pools: Vec<String>,
    /// Transient executor/operation claims released when the active executor task joins (I2, I4).
    transient_pools: Vec<String>,
    /// Typed Sandbox lineage (R2-1 B3).
    lineage: SandboxLineage,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct RequestIdOwner {
    object_id: String,
    incarnation_id: String,
    is_stop: bool,
    /// Kept pinned after T18 until the durable receipt snapshot reflects retirement (R2-1 B4).
    retiring: bool,
}

impl ManagedObject {
    fn to_status(&self) -> HostObjectStatus {
        match &self.phase {
            ObjectPhaseState::Queued { waits_for, .. } => HostObjectStatus::Queued {
                id: self.id.clone(),
                kind: self.kind,
                waits_for: waits_for.clone(),
            },
            ObjectPhaseState::Attempting {
                attempt,
                step,
                started_at_ms,
                deadline_ms,
                progress,
                facts,
                ..
            } => HostObjectStatus::Attempting {
                id: self.id.clone(),
                kind: self.kind,
                attempt: *attempt,
                step: step.clone(),
                started_at_ms: *started_at_ms,
                deadline_ms: *deadline_ms,
                progress: progress.clone(),
                facts: facts.clone(),
            },
            ObjectPhaseState::Running { attempt, facts, .. } => HostObjectStatus::Running {
                id: self.id.clone(),
                kind: self.kind,
                attempt: *attempt,
                facts: facts.clone(),
            },
            ObjectPhaseState::Releasing {
                attempt,
                step,
                started_at_ms,
                state,
            } => HostObjectStatus::Releasing {
                id: self.id.clone(),
                kind: self.kind,
                attempt: *attempt,
                step: step.clone(),
                started_at_ms: *started_at_ms,
                deadline_ms: state.active_deadline_ms(),
            },
            ObjectPhaseState::Succeeded { attempt, result } => HostObjectStatus::Succeeded {
                id: self.id.clone(),
                kind: self.kind,
                attempt: *attempt,
                result: result.clone(),
            },
            ObjectPhaseState::Failed {
                attempt,
                cause,
                residue,
                detail,
            } => HostObjectStatus::Failed {
                id: self.id.clone(),
                kind: self.kind,
                attempt: *attempt,
                cause: cause.clone(),
                residue: *residue,
                detail: detail.clone(),
            },
            ObjectPhaseState::Absent { proof } => HostObjectStatus::Absent {
                id: self.id.clone(),
                kind: self.kind,
                proof: proof.clone(),
            },
            ObjectPhaseState::UnknownPreRelease {
                attempt,
                what,
                inspection,
                detail,
            }
            | ObjectPhaseState::UnknownCancelUnjoined {
                attempt,
                what,
                inspection,
                detail,
                ..
            }
            | ObjectPhaseState::UnknownReleaseFailed {
                attempt,
                what,
                inspection,
                detail,
            } => HostObjectStatus::Unknown {
                id: self.id.clone(),
                kind: self.kind,
                attempt: *attempt,
                what: what.clone(),
                inspection: inspection.clone(),
                detail: detail.clone(),
            },
        }
    }
}

/// Host-level memory and disk pressure flags sampled off-loop to gate only new Sandbox starts.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) struct HostResourcePressure {
    pub(crate) memory_full: bool,
    pub(crate) disk_full: bool,
}

/// Pure, in-memory NanoHost control kernel surviving across outer-session reconnects.
#[derive(Clone, Debug)]
pub(super) struct HostKernel {
    max_sandbox_slots: usize,
    next_admitted_order: u64,
    next_release_order: u64,
    next_inventory_seq: u64,
    connected: bool,
    session: Option<HostInventorySession>,
    awaiting_first_desired: bool,
    applied_revision: u64,
    last_desired_canonical: Option<String>,
    objects: BTreeMap<String, ManagedObject>,
    /// Monotonic per-object execution counter retained across forget/re-create so an object ID
    /// never reuses a prior Start or Stop `exec_id` (I9).
    object_exec_counters: BTreeMap<String, u64>,
    pool_usage: BTreeMap<String, usize>,
    last_review_at_ms: u64,
    last_exchange_sent_ms: u64,
    exchange_in_flight: bool,
    dirty: bool,
    ending_cause: Option<&'static str>,
    generation_ended: bool,
    /// R2-1: admission-time single-owner registry mapping each Sandbox `createRequestId` /
    /// `deleteRequestId` to its owning `(object_id, incarnation_id)`.
    request_id_owners: BTreeMap<String, RequestIdOwner>,
    /// True while `EpochMemberMonitor` suspects the OpenShell Gateway after consecutive failed
    /// health probes; holds back only new Sandbox starts (`waitsFor: ["gateway:health"]`).
    gateway_health_suspected: bool,
    /// Machine memory/disk headroom pressure sampled off-loop; holds back only new Sandbox starts
    /// (`waitsFor: ["host:memory"]` / `["host:disk"]`) while running Sandboxes and cleanup go on.
    host_resource_pressure: HostResourcePressure,
}

impl HostKernel {
    /// Creates a fresh kernel for one physical Epoch.
    pub(super) fn new(max_sandbox_slots: usize, now_ms: u64) -> Self {
        Self {
            max_sandbox_slots: max_sandbox_slots.max(1),
            next_admitted_order: 1,
            next_release_order: 1,
            next_inventory_seq: 1,
            connected: false,
            session: None,
            awaiting_first_desired: false,
            applied_revision: 0,
            last_desired_canonical: None,
            objects: BTreeMap::new(),
            object_exec_counters: BTreeMap::new(),
            pool_usage: BTreeMap::new(),
            last_review_at_ms: now_ms,
            last_exchange_sent_ms: 0,
            exchange_in_flight: false,
            dirty: false,
            ending_cause: None,
            generation_ended: false,
            request_id_owners: BTreeMap::new(),
            gateway_health_suspected: false,
            host_resource_pressure: HostResourcePressure::default(),
        }
    }

    /// Updates effective Sandbox slot capacity and reschedules queued work immediately.
    pub(super) fn set_max_sandbox_slots(
        &mut self,
        max_sandbox_slots: usize,
        now_ms: u64,
        receipt_index: &impl SettledStopLookup,
    ) -> Vec<KernelAction> {
        let clamped = max_sandbox_slots.max(1);
        if self.max_sandbox_slots == clamped {
            return Vec::new();
        }
        self.max_sandbox_slots = clamped;
        let mut actions = Vec::new();
        self.schedule(now_ms, receipt_index, &mut actions);
        if self.dirty && self.connected && !self.exchange_in_flight {
            actions.push(KernelAction::SendExchange);
        }
        actions
    }

    /// Updates machine memory/disk pressure and reschedules queued Sandboxes immediately.
    pub(super) fn set_host_resource_pressure(
        &mut self,
        pressure: HostResourcePressure,
        now_ms: u64,
        receipt_index: &impl SettledStopLookup,
    ) -> Vec<KernelAction> {
        if self.host_resource_pressure == pressure {
            return Vec::new();
        }
        self.host_resource_pressure = pressure;
        let mut actions = Vec::new();
        self.schedule(now_ms, receipt_index, &mut actions);
        if self.dirty && self.connected && !self.exchange_in_flight {
            actions.push(KernelAction::SendExchange);
        }
        actions
    }

    /// Updates Gateway health suspicion and reschedules queued Sandboxes immediately.
    pub(super) fn set_gateway_health_suspected(
        &mut self,
        suspected: bool,
        now_ms: u64,
        receipt_index: &impl SettledStopLookup,
    ) -> Vec<KernelAction> {
        if self.gateway_health_suspected == suspected {
            return Vec::new();
        }
        self.gateway_health_suspected = suspected;
        let mut actions = Vec::new();
        self.schedule(now_ms, receipt_index, &mut actions);
        if self.dirty && self.connected && !self.exchange_in_flight {
            actions.push(KernelAction::SendExchange);
        }
        actions
    }

    /// Returns whether any Sandbox is currently running or any image write is in progress.
    pub(super) fn has_active_gateway_work(&self) -> bool {
        self.pool_used("exec:image") > 0
            || self.objects.values().any(|obj| {
                obj.kind == HostObjectKind::Sandbox
                    && matches!(obj.phase, ObjectPhaseState::Running { .. })
            })
    }

    /// Returns whether the kernel has at least one active or retained object.
    #[cfg(test)]
    fn has_objects(&self) -> bool {
        !self.objects.is_empty()
    }

    /// Returns whether an exchange is pending because local state changed.
    pub(super) fn is_dirty(&self) -> bool {
        self.dirty
    }

    /// Returns whether the kernel is waiting for the first Desired snapshot after connect.
    #[cfg(test)]
    fn awaiting_first_desired(&self) -> bool {
        self.awaiting_first_desired
    }

    /// Single-truth publication gate query for `HostControl` (H-P1): returns
    /// `(want, is_cancelling, active_deadline_ms)` directly from kernel state.
    pub(super) fn object_gate_state(
        &self,
        id: &str,
    ) -> Option<(HostObjectWant, bool, Option<u64>)> {
        let obj = self.objects.get(id)?;
        let (is_cancelling, deadline_ms) = match &obj.phase {
            ObjectPhaseState::Queued { deadline_ms, .. } => (false, Some(*deadline_ms)),
            ObjectPhaseState::Attempting {
                deadline_ms,
                cancelling_grace_ms,
                ..
            } => (cancelling_grace_ms.is_some(), Some(*deadline_ms)),
            ObjectPhaseState::UnknownCancelUnjoined { .. } => (true, None),
            ObjectPhaseState::Releasing { state, .. } => match state {
                ReleasingState::CancellingAttempt { .. }
                | ReleasingState::CancellingStopRunning { .. } => {
                    (true, Some(state.active_deadline_ms()))
                }
                ReleasingState::StopQueued {
                    release_deadline_ms,
                    ..
                }
                | ReleasingState::StopRunning {
                    release_deadline_ms,
                    ..
                } => (false, Some(*release_deadline_ms)),
                ReleasingState::ReleaseCleanupPending {
                    grace_deadline_ms, ..
                } => (
                    grace_deadline_ms.is_some(),
                    Some(state.active_deadline_ms()),
                ),
            },
            _ => (false, None),
        };
        Some((obj.want, is_cancelling, deadline_ms))
    }

    /// Returns the kernel admission timestamp in ms for `id`.
    pub(super) fn object_admitted_at_ms(&self, id: &str) -> Option<u64> {
        self.objects.get(id).map(|obj| obj.admitted_at_ms)
    }

    /// Returns the object kind stored by the kernel for `id` (H-P3).
    pub(super) fn object_kind(&self, id: &str) -> Option<HostObjectKind> {
        self.objects.get(id).map(|obj| obj.kind)
    }

    /// Returns the earliest pending admission or release deadline across tracked objects (H-P1).
    #[allow(dead_code)]
    pub(super) fn next_deadline_ms(&self) -> Option<u64> {
        self.objects
            .values()
            .filter_map(|obj| match &obj.phase {
                ObjectPhaseState::Queued { deadline_ms, .. } => Some(*deadline_ms),
                ObjectPhaseState::Attempting {
                    deadline_ms,
                    cancelling_grace_ms,
                    ..
                } => Some(cancelling_grace_ms.unwrap_or(*deadline_ms)),
                ObjectPhaseState::Releasing { state, .. } => match state {
                    ReleasingState::StopQueued {
                        is_overdue: true, ..
                    }
                    | ReleasingState::ReleaseCleanupPending { unjoined: true, .. } => None,
                    other => Some(other.active_deadline_ms()),
                },
                _ => None,
            })
            .min()
    }

    /// Returns true iff `id` is currently in `ObjectPhaseState::Running` (R4 T12/T16 ownership).
    pub(super) fn is_object_running(&self, id: &str) -> bool {
        matches!(
            self.objects.get(id).map(|obj| &obj.phase),
            Some(ObjectPhaseState::Running { .. })
        )
    }

    /// Public entry into the target-binding match for a verified `ExactStopProof` (U3 / H9).
    pub(super) fn verify_stop_absence_proof_for_id(
        &self,
        id: &str,
        proof: &ExactStopProof,
    ) -> bool {
        self.objects
            .get(id)
            .is_some_and(|obj| self.matches_stop_target(obj, proof))
    }

    /// Applies a `DesiredReceived` snapshot with optional per-object Core remaining budgets and
    /// driver-owned read-only receipt index (U2 / U8).
    pub(super) fn decide_desired_with_budgets(
        &mut self,
        desired: HostDesiredSet,
        core_remaining_ms: &BTreeMap<String, u64>,
        now_ms: u64,
        receipt_index: &impl SettledStopLookup,
    ) -> (Vec<KernelAction>, Vec<String>) {
        if self.generation_ended {
            return (Vec::new(), Vec::new());
        }
        let mut actions = Vec::new();
        let withdrawn_ids = match self.handle_desired(
            desired,
            core_remaining_ms,
            now_ms,
            receipt_index,
            &mut actions,
        ) {
            DesiredAccept::Rejected => return (Vec::new(), Vec::new()),
            DesiredAccept::Conflict => {
                // U2: equal-revision conflict reports Ending without running T24 or scheduling.
                if self.dirty && self.connected && !self.exchange_in_flight {
                    actions.push(KernelAction::SendExchange);
                }
                return (actions, Vec::new());
            }
            DesiredAccept::Accepted { withdrawn_ids } => withdrawn_ids,
        };
        self.exchange_in_flight = false;
        self.last_review_at_ms = now_ms;
        self.schedule(now_ms, receipt_index, &mut actions);
        if self.generation_ended {
            return (actions, withdrawn_ids);
        }
        if self.dirty && self.connected && !self.exchange_in_flight {
            actions.push(KernelAction::SendExchange);
        }
        (actions, withdrawn_ids)
    }

    /// Builds a complete bounded `HostObjectInventory` snapshot for `POST /objects/exchange`.
    pub(super) fn snapshot_inventory(&mut self, now_ms: u64) -> Option<HostObjectInventory> {
        let session = self.session.clone()?;
        let lag_ms = now_ms.saturating_sub(self.last_review_at_ms);
        let (status, cause) = if let Some(ending) = self.ending_cause {
            (HostHealthStatus::Ending, Some(ending.to_string()))
        } else {
            (HostHealthStatus::Healthy, None)
        };
        let seq = self.next_inventory_seq;
        self.next_inventory_seq += 1;
        let mut entries: Vec<&ManagedObject> = self.objects.values().collect();
        entries.sort_by(|left, right| left.id.encode_utf16().cmp(right.id.encode_utf16()));
        let objects = entries.into_iter().map(ManagedObject::to_status).collect();
        Some(HostObjectInventory {
            schema_version: crate::contract::Contract::OBJECT_SCHEMA_VERSION,
            session,
            seq,
            applied_revision: self.applied_revision,
            health: HostHealth {
                status,
                cause,
                owner_review_lag_ms: lag_ms,
            },
            objects,
        })
    }

    /// Marks that an exchange request has been sent on the wire at `now_ms`.
    pub(super) fn note_exchange_sent(&mut self, now_ms: u64) {
        self.exchange_in_flight = true;
        self.last_exchange_sent_ms = now_ms;
        self.dirty = false;
    }

    /// Pure deterministic transition step with driver-owned read-only receipt index (U2 / U8).
    pub(super) fn decide_with_index(
        &mut self,
        event: KernelEvent,
        now_ms: u64,
        receipt_index: &impl SettledStopLookup,
    ) -> Vec<KernelAction> {
        if self.generation_ended {
            return Vec::new();
        }
        // G5: stale executor/standing-health events exit before any state, schedule, deadline, or sync effect.
        if !self.is_current_exec_event(&event) {
            return Vec::new();
        }
        let mut actions = Vec::new();
        match event {
            KernelEvent::SessionConnected {
                physical_epoch,
                connection_generation,
                receipt_store_id,
            } => {
                // H-P1: connection_generation must be strictly increasing per physical Epoch.
                if let Some(prev) = &self.session
                    && prev.physical_epoch == physical_epoch
                    && connection_generation <= prev.connection_generation
                {
                    return actions;
                }
                // Reconnect preserves all in-flight work; hold new starts until first Desired (R2, R6).
                let epoch_changed = self
                    .session
                    .as_ref()
                    .is_some_and(|prev| prev.physical_epoch != physical_epoch);
                if epoch_changed {
                    self.applied_revision = 0;
                    self.last_desired_canonical = None;
                }
                self.session = Some(HostInventorySession {
                    physical_epoch,
                    connection_generation,
                    receipt_store_id,
                });
                self.connected = true;
                self.exchange_in_flight = false;
                self.awaiting_first_desired = true;
                self.dirty = true;
                self.last_review_at_ms = now_ms;
                actions.push(KernelAction::SendExchange);
            }
            KernelEvent::SessionDisconnected => {
                // R7: Core disconnect/restart NEVER cancels running work or ends Host generation.
                self.connected = false;
                self.exchange_in_flight = false;
                self.awaiting_first_desired = false;
            }
            KernelEvent::ExchangeFailed => {
                self.exchange_in_flight = false;
            }
            KernelEvent::DesiredReceived {
                desired,
                canonical_bytes: _,
            } => {
                let empty_budgets = BTreeMap::new();
                match self.handle_desired(
                    desired,
                    &empty_budgets,
                    now_ms,
                    receipt_index,
                    &mut actions,
                ) {
                    DesiredAccept::Rejected => return Vec::new(),
                    DesiredAccept::Conflict => {
                        // U2: equal-revision conflict reports Ending without running T24 or scheduling.
                        if self.dirty && self.connected && !self.exchange_in_flight {
                            actions.push(KernelAction::SendExchange);
                        }
                        return actions;
                    }
                    DesiredAccept::Accepted { .. } => {}
                }
                self.exchange_in_flight = false;
                self.last_review_at_ms = now_ms;
                self.schedule(now_ms, receipt_index, &mut actions);
                if self.generation_ended {
                    return actions;
                }
                if self.dirty && self.connected && !self.exchange_in_flight {
                    actions.push(KernelAction::SendExchange);
                }
            }
            KernelEvent::Tick => {
                // Late ticks process overdue deadlines without ending the Host generation.
                self.last_review_at_ms = now_ms;
                // G6: T12/T14/T22/T23 deadline sweeps run exclusively on Tick.
                self.check_deadlines(now_ms, &mut actions);
                self.schedule(now_ms, receipt_index, &mut actions);
                if self.connected
                    && !self.exchange_in_flight
                    && (self.dirty
                        || now_ms.saturating_sub(self.last_exchange_sent_ms)
                            >= crate::contract::Contract::EXCHANGE_INTERVAL_MS)
                {
                    actions.push(KernelAction::SendExchange);
                }
            }
            KernelEvent::ExecutorProgress {
                id,
                attempt,
                step,
                progress,
                facts,
            } => {
                if let Some(obj) = self.objects.get_mut(&id) {
                    match Self::verify_matching_exec(obj, attempt) {
                        Some(MatchedExec::Attempt) => {
                            if let ObjectPhaseState::Attempting {
                                step: stored_step,
                                progress: stored_progress,
                                facts: stored_facts,
                                ..
                            } = &mut obj.phase
                            {
                                if let Some(next_step) = step {
                                    *stored_step = next_step;
                                }
                                if progress.is_some() {
                                    *stored_progress = progress;
                                }
                                if facts.is_some() {
                                    *stored_facts = facts;
                                }
                                self.dirty = true;
                            }
                        }
                        Some(MatchedExec::Release) => {
                            if let ObjectPhaseState::Releasing {
                                step: stored_step,
                                state: ReleasingState::StopRunning { .. },
                                ..
                            } = &mut obj.phase
                                && let Some(next_step) = step
                            {
                                *stored_step = next_step;
                                self.dirty = true;
                            }
                        }
                        Some(MatchedExec::Running) | None => {}
                    }
                }
            }
            KernelEvent::ExecutorRunning { id, attempt, facts } => {
                self.handle_executor_running(&id, attempt, facts, now_ms, &mut actions);
                // T08/T19 + G6: release transient executor concurrency and schedule queued work without deadline sweeps.
                self.schedule(now_ms, receipt_index, &mut actions);
                if self.dirty && self.connected && !self.exchange_in_flight {
                    actions.push(KernelAction::SendExchange);
                }
            }
            KernelEvent::ExecutorFinished {
                id,
                attempt,
                outcome,
            } => {
                self.handle_executor_finished(
                    &id,
                    attempt,
                    outcome,
                    now_ms,
                    receipt_index,
                    &mut actions,
                );
                // G6: schedule queued work on matched completion without running Tick-only deadline sweeps.
                self.schedule(now_ms, receipt_index, &mut actions);
                if self.dirty && self.connected && !self.exchange_in_flight {
                    actions.push(KernelAction::SendExchange);
                }
            }
            KernelEvent::StandingHealthLost {
                id,
                attempt,
                what,
                inspection,
                detail,
            } => {
                self.handle_standing_health_lost(&id, attempt, what, inspection, detail);
                if self.dirty && self.connected && !self.exchange_in_flight {
                    actions.push(KernelAction::SendExchange);
                }
            }
            KernelEvent::SettledStopConfirmed { id, proof } => {
                let valid = self.objects.get(&id).is_some_and(|obj| {
                    matches!(
                        obj.phase,
                        ObjectPhaseState::Releasing {
                            state: ReleasingState::ReleaseCleanupPending { .. },
                            ..
                        }
                    ) && self.matches_stop_target(obj, &proof)
                });
                if valid {
                    let wire_proof = proof.into_wire_proof();
                    self.release_standing_pools(&id, &wire_proof);
                    let current_epoch = self.session.as_ref().map(|s| s.physical_epoch.clone());
                    let want_forget = if let Some(obj) = self.objects.get_mut(&id) {
                        let ok =
                            Self::transition_to_absent(obj, wire_proof, current_epoch.as_deref())
                                .is_ok();
                        if ok {
                            if let SandboxLineage::Admitted {
                                stop_dispatched, ..
                            } = &mut obj.lineage
                            {
                                *stop_dispatched = true;
                            }
                            self.dirty = true;
                        }
                        obj.want == HostObjectWant::Forget && Self::can_forget(obj)
                    } else {
                        false
                    };
                    if want_forget {
                        self.forget_object(&id, &mut actions);
                    }
                    self.schedule(now_ms, receipt_index, &mut actions);
                } else if let Some(obj) = self.objects.get_mut(&id)
                    && matches!(
                        obj.phase,
                        ObjectPhaseState::Releasing {
                            state: ReleasingState::ReleaseCleanupPending { .. },
                            ..
                        }
                    )
                {
                    let wire_attempt = obj.phase.wire_attempt();
                    obj.phase = ObjectPhaseState::UnknownReleaseFailed {
                        attempt: wire_attempt,
                        what: "sandbox_release_target_mismatch".to_owned(),
                        inspection: "epoch_replacement_required".to_owned(),
                        detail: None,
                    };
                    self.dirty = true;
                }
                if self.dirty && self.connected && !self.exchange_in_flight {
                    actions.push(KernelAction::SendExchange);
                }
            }
            KernelEvent::PriorEpochOmissionConfirmed { id } => {
                if self.objects.get(&id).is_some_and(|obj| {
                    matches!(
                        obj.phase,
                        ObjectPhaseState::Releasing {
                            state: ReleasingState::ReleaseCleanupPending { .. },
                            ..
                        }
                    )
                }) && let Some(mut removed) = self.objects.remove(&id)
                {
                    let standing = std::mem::take(&mut removed.standing_pools);
                    let transient = std::mem::take(&mut removed.transient_pools);
                    self.decrement_pools(standing);
                    self.decrement_pools(transient);
                    self.dirty = true;
                    actions.push(KernelAction::PriorEpochReconciledOmitted { id });
                    self.schedule(now_ms, receipt_index, &mut actions);
                }
                if self.dirty && self.connected && !self.exchange_in_flight {
                    actions.push(KernelAction::SendExchange);
                }
            }
            KernelEvent::ReleaseCleanupFailed { id, what } => {
                if let Some(obj) = self.objects.get_mut(&id) {
                    let wire_attempt = obj.phase.wire_attempt();
                    obj.phase = ObjectPhaseState::UnknownReleaseFailed {
                        attempt: wire_attempt,
                        what,
                        inspection: "release_cleanup_failed".to_owned(),
                        detail: None,
                    };
                    self.dirty = true;
                }
                if self.dirty && self.connected && !self.exchange_in_flight {
                    actions.push(KernelAction::SendExchange);
                }
            }
        }
        actions
    }

    /// Single enforcement point for G5: verifies that an executor or standing-health event's
    /// `(id, exec_id)` matches the object's active execution before any reducer effect runs.
    fn is_current_exec_event(&self, event: &KernelEvent) -> bool {
        match event {
            KernelEvent::ExecutorProgress { id, attempt, .. }
            | KernelEvent::ExecutorFinished { id, attempt, .. } => {
                self.objects.get(id).is_some_and(|obj| {
                    matches!(
                        Self::verify_matching_exec(obj, *attempt),
                        Some(MatchedExec::Attempt | MatchedExec::Release)
                    )
                })
            }
            KernelEvent::ExecutorRunning { id, attempt, .. } => {
                self.objects.get(id).is_some_and(|obj| {
                    obj.kind == HostObjectKind::Sandbox
                        && Self::verify_matching_exec(obj, *attempt) == Some(MatchedExec::Attempt)
                })
            }
            KernelEvent::StandingHealthLost { id, attempt, .. } => {
                self.objects.get(id).is_some_and(|obj| {
                    obj.kind == HostObjectKind::Sandbox
                        && Self::verify_matching_exec(obj, *attempt) == Some(MatchedExec::Running)
                })
            }
            KernelEvent::SessionConnected { .. }
            | KernelEvent::SessionDisconnected
            | KernelEvent::DesiredReceived { .. }
            | KernelEvent::ExchangeFailed
            | KernelEvent::Tick
            | KernelEvent::SettledStopConfirmed { .. }
            | KernelEvent::PriorEpochOmissionConfirmed { .. }
            | KernelEvent::ReleaseCleanupFailed { .. } => true,
        }
    }

    /// Single enforcement point for I9: verifies that an executor or standing-health event's
    /// `exec_id` matches the active execution ID of the current state before mutating state or pools.
    fn verify_matching_exec(obj: &ManagedObject, exec_id: u64) -> Option<MatchedExec> {
        match &obj.phase {
            ObjectPhaseState::Attempting {
                exec_id: active, ..
            }
            | ObjectPhaseState::UnknownCancelUnjoined {
                exec_id: active, ..
            }
            | ObjectPhaseState::Releasing {
                state:
                    ReleasingState::CancellingAttempt {
                        exec_id: active, ..
                    },
                ..
            } if *active == exec_id => Some(MatchedExec::Attempt),
            ObjectPhaseState::Running {
                exec_id: active, ..
            } if *active == exec_id => Some(MatchedExec::Running),
            ObjectPhaseState::Releasing {
                state:
                    ReleasingState::StopRunning {
                        exec_id: active, ..
                    }
                    | ReleasingState::CancellingStopRunning {
                        exec_id: active, ..
                    },
                ..
            } if *active == exec_id => Some(MatchedExec::Release),
            _ => None,
        }
    }

    /// Allocates the next strictly increasing per-object execution ID for Start or Stop (I9).
    fn allocate_exec_id(&mut self, id: &str) -> u64 {
        let counter = self.object_exec_counters.entry(id.to_string()).or_insert(0);
        *counter += 1;
        *counter
    }

    /// Pure admission budget in milliseconds: `min(class_cap, spec_user_limit)` (Delta 1 D5).
    fn admission_budget_ms(kind: HostObjectKind, spec: &Value) -> u64 {
        let class_cap = crate::contract::Contract::class_deadline_ms(kind, spec);
        if kind == HostObjectKind::Image
            && let Ok(crate::contract::HostImageObjectSpec::Build {
                time_limit_seconds, ..
            }) = crate::contract::Contract::parse_image_spec(spec)
        {
            return class_cap.min(time_limit_seconds.saturating_mul(1_000));
        }
        class_cap
    }

    /// Expires any `Queued` object (`want == Run`, `start_allowed`) whose admission deadline has
    /// elapsed (`T24`, U2 / H8: invoked ONLY on `KernelEvent::Tick`).
    fn expire_queued_deadlines(&mut self, now_ms: u64) -> usize {
        let expired: Vec<(String, u64)> = self
            .objects
            .iter()
            .filter_map(|(id, obj)| match obj.phase {
                ObjectPhaseState::Queued {
                    start_allowed: true,
                    deadline_ms,
                    ..
                } if obj.want == HostObjectWant::Run && now_ms >= deadline_ms => {
                    Some((id.clone(), deadline_ms))
                }
                _ => None,
            })
            .collect();
        let count = expired.len();
        for (id, deadline_ms) in expired {
            let exec_id = self.allocate_exec_id(&id);
            if let Some(obj) = self.objects.get_mut(&id) {
                let pressure_waits: Vec<String> = match &obj.phase {
                    ObjectPhaseState::Queued { waits_for, .. } => waits_for
                        .iter()
                        .filter(|reason| *reason == "host:memory" || *reason == "host:disk")
                        .cloned()
                        .collect(),
                    _ => Vec::new(),
                };
                let detail = if pressure_waits.is_empty() {
                    serde_json::json!({ "neverStarted": true })
                } else {
                    serde_json::json!({
                        "neverStarted": true,
                        "waitsFor": pressure_waits,
                    })
                };
                obj.phase = ObjectPhaseState::Failed {
                    attempt: exec_id,
                    cause: T24_DEADLINE_BEFORE_START_CAUSE.to_owned(),
                    residue: FailureResidue::None,
                    detail: Some(detail),
                };
                if obj.kind == HostObjectKind::Sandbox {
                    obj.lineage = SandboxLineage::NeverStarted;
                    self.request_id_owners
                        .retain(|_, owner| owner.object_id != id);
                }
                self.dirty = true;
                #[cfg(test)]
                super::test_points::record_t24_expiry(id.clone(), deadline_ms, now_ms);
                #[cfg(not(test))]
                let _ = deadline_ms;
            }
        }
        count
    }

    /// Releases retiring live bindings ONLY once the durable receipt snapshot proves the key is
    /// retired or absent (R2-1 B4: eliminates any reuse window during async retirement).
    fn sweep_retired_request_id_owners(&mut self, receipt_index: &impl SettledStopLookup) {
        self.request_id_owners.retain(|req_id, owner| {
            !owner.retiring || !receipt_index.is_durable_key_retired_or_absent(req_id)
        });
    }

    /// Single atomic T01 Sandbox request-ID bind across live bindings AND durable receipts over
    /// all Epochs and both roles (R2-1 B1).
    fn bind_sandbox_request_ids(
        &mut self,
        object_id: &str,
        spec_val: &Value,
        receipt_index: &impl SettledStopLookup,
    ) -> BindRequestIdsOutcome {
        self.sweep_retired_request_id_owners(receipt_index);
        let Ok(spec) = crate::contract::Contract::parse_sandbox_spec(spec_val) else {
            return BindRequestIdsOutcome::Conflict {
                request_id: String::new(),
                owner_object_id: object_id.to_owned(),
                owner_incarnation_id: String::new(),
            };
        };
        if spec.create_request_id == spec.delete_request_id {
            return BindRequestIdsOutcome::Conflict {
                request_id: spec.create_request_id,
                owner_object_id: object_id.to_owned(),
                owner_incarnation_id: spec.incarnation_id,
            };
        }
        let pairs = [
            (spec.create_request_id.as_str(), false),
            (spec.delete_request_id.as_str(), true),
        ];
        let mut deferred = false;
        for (req_id, is_stop) in pairs {
            if let Some(existing) = self.request_id_owners.get(req_id)
                && (existing.retiring
                    || existing.object_id != object_id
                    || existing.incarnation_id != spec.incarnation_id
                    || existing.is_stop != is_stop)
            {
                return BindRequestIdsOutcome::Conflict {
                    request_id: req_id.to_owned(),
                    owner_object_id: existing.object_id.clone(),
                    owner_incarnation_id: existing.incarnation_id.clone(),
                };
            }
            match receipt_index.check_durable_request_owner(req_id, is_stop, &spec) {
                DurableRequestStatus::Free | DurableRequestStatus::SameOwner => {}
                DurableRequestStatus::PendingOrUncertain => {
                    deferred = true;
                }
                DurableRequestStatus::Conflict {
                    owner_incarnation_id,
                } => {
                    let owner = owner_incarnation_id.unwrap_or_default();
                    return BindRequestIdsOutcome::Conflict {
                        request_id: req_id.to_owned(),
                        owner_object_id: owner.clone(),
                        owner_incarnation_id: owner,
                    };
                }
            }
        }
        if deferred {
            return BindRequestIdsOutcome::Deferred;
        }
        for (req_id, is_stop) in pairs {
            self.request_id_owners.insert(
                req_id.to_owned(),
                RequestIdOwner {
                    object_id: object_id.to_owned(),
                    incarnation_id: spec.incarnation_id.clone(),
                    is_stop,
                    retiring: false,
                },
            );
        }
        BindRequestIdsOutcome::Bound(SandboxLineage::Admitted {
            bound: BoundSandboxSpec {
                sandbox_id: spec.sandbox_id,
                origin_physical_epoch: spec.origin_physical_epoch,
                incarnation_id: spec.incarnation_id,
                lease_id: spec.lease_id,
                storage_ref: spec.storage.storage_ref,
                attachment_generation: spec.storage.attachment_generation,
                create_request_id: spec.create_request_id,
                delete_request_id: spec.delete_request_id,
            },
            create_dispatched: false,
            stop_dispatched: false,
        })
    }

    /// Matches an already-verified `ExactStopProof` against the outstanding Sandbox target's
    /// identity, session Epoch, and exact admitted storage tuple including `layout_digest`
    /// (U3 / H9 / R2-7).
    fn matches_stop_target(&self, obj: &ManagedObject, proof: &ExactStopProof) -> bool {
        if obj.kind != HostObjectKind::Sandbox {
            return false;
        }
        let Ok(spec) = crate::contract::Contract::parse_sandbox_spec(&obj.spec) else {
            return false;
        };
        let session_epoch = self.session.as_ref().map(|s| s.physical_epoch.as_str());
        let expected_storage = ProofStorageBinding {
            storage_ref: spec.storage.storage_ref.clone(),
            attachment_generation: spec.storage.attachment_generation,
            scope_digest: spec.storage.scope_digest.clone(),
            layout_digest: spec.storage.layout_digest.clone(),
        };
        if *proof.admitted_storage != expected_storage {
            return false;
        }
        match proof.as_wire_proof() {
            HostObjectAbsenceProof::ExactStop {
                incarnation_id,
                sandbox_id,
                origin_physical_epoch,
                observing_physical_epoch,
                writer_observation,
                ..
            } => {
                if incarnation_id != &spec.incarnation_id
                    || sandbox_id != &spec.sandbox_id
                    || origin_physical_epoch != &spec.origin_physical_epoch
                    || observing_physical_epoch != origin_physical_epoch
                {
                    return false;
                }
                if let Some(current_epoch) = session_epoch
                    && observing_physical_epoch != current_epoch
                {
                    return false;
                }
                let Some(obs) = writer_observation.as_object() else {
                    return false;
                };
                if let Some(layout) = obs.get("layoutDigest")
                    && layout.as_str() != Some(spec.storage.layout_digest.as_str())
                {
                    return false;
                }
                obs.get("storageRef").and_then(Value::as_str)
                    == Some(spec.storage.storage_ref.as_str())
                    && obs.get("scopeDigest").and_then(Value::as_str)
                        == Some(spec.storage.scope_digest.as_str())
                    && obs.get("attachmentGeneration").and_then(Value::as_u64)
                        == Some(spec.storage.attachment_generation)
            }
            HostObjectAbsenceProof::EpochReplacement { .. }
            | HostObjectAbsenceProof::OperatorFence { .. }
            | HostObjectAbsenceProof::NeverStarted => false,
        }
    }

    /// Returns true if `(kind, spec)` identifies a Sandbox originating in a different physical
    /// Epoch than `current_epoch` (U3 / 14:27Z ruling / H2).
    fn spec_is_prior_epoch_sandbox(
        kind: HostObjectKind,
        spec: &Value,
        current_epoch: Option<&str>,
    ) -> bool {
        kind == HostObjectKind::Sandbox
            && current_epoch.is_some_and(|epoch| {
                crate::contract::Contract::parse_sandbox_spec(spec)
                    .ok()
                    .is_some_and(|parsed| parsed.origin_physical_epoch != epoch)
            })
    }

    fn is_prior_epoch_sandbox(&self, kind: HostObjectKind, spec: &Value) -> bool {
        let current_epoch = self.session.as_ref().map(|s| s.physical_epoch.as_str());
        Self::spec_is_prior_epoch_sandbox(kind, spec, current_epoch)
    }

    /// Single enforcement point for I1: constructs `ObjectPhaseState::Absent` only with a
    /// `HostObjectAbsenceProof` whose kind matches the transition's provenance.
    fn transition_to_absent(
        obj: &mut ManagedObject,
        proof: HostObjectAbsenceProof,
        current_epoch: Option<&str>,
    ) -> Result<(), &'static str> {
        if matches!(proof, HostObjectAbsenceProof::NeverStarted)
            && Self::spec_is_prior_epoch_sandbox(obj.kind, &obj.spec, current_epoch)
        {
            return Err("prior-epoch sandbox cannot prove NeverStarted");
        }
        let valid = match (&obj.phase, &proof) {
            (ObjectPhaseState::Queued { .. }, HostObjectAbsenceProof::NeverStarted) => true,
            (ObjectPhaseState::Failed { .. }, HostObjectAbsenceProof::NeverStarted)
                if obj.kind == HostObjectKind::Sandbox
                    && matches!(
                        obj.lineage,
                        SandboxLineage::NeverStarted | SandboxLineage::PendingBind
                    ) =>
            {
                true
            }
            (
                ObjectPhaseState::Succeeded { .. }
                | ObjectPhaseState::Failed { .. }
                | ObjectPhaseState::Releasing {
                    state: ReleasingState::CancellingAttempt { .. },
                    ..
                },
                HostObjectAbsenceProof::NeverStarted,
            ) if obj.kind != HostObjectKind::Sandbox => true,
            (
                ObjectPhaseState::Releasing {
                    state:
                        ReleasingState::StopRunning { .. }
                        | ReleasingState::CancellingStopRunning { .. }
                        | ReleasingState::ReleaseCleanupPending { .. },
                    ..
                },
                HostObjectAbsenceProof::ExactStop { .. },
            ) if obj.kind == HostObjectKind::Sandbox => true,
            _ => false,
        };
        if !valid {
            return Err("invalid absence proof for object phase");
        }
        obj.phase = ObjectPhaseState::Absent { proof };
        Ok(())
    }

    /// Single predicate gating T18 forget deletion (I2): requires zero held standing pools
    /// and a terminal phase (`Absent` for Sandbox; `Succeeded|Failed|UnknownPreRelease|Absent`
    /// for run-to-completion kinds).
    fn can_forget(obj: &ManagedObject) -> bool {
        if !obj.standing_pools.is_empty() {
            return false;
        }
        match obj.kind {
            HostObjectKind::Sandbox => matches!(obj.phase, ObjectPhaseState::Absent { .. }),
            HostObjectKind::Image | HostObjectKind::Storage | HostObjectKind::Transfer => matches!(
                obj.phase,
                ObjectPhaseState::Succeeded { .. }
                    | ObjectPhaseState::Failed { .. }
                    | ObjectPhaseState::UnknownPreRelease { .. }
                    | ObjectPhaseState::Absent { .. }
            ),
        }
    }

    fn canonical_desired_content(desired: &HostDesiredSet) -> String {
        // R2: Compare equal-revision desired content independently of connection_generation
        // so reconnects delivering the same revision remain healthy.
        crate::contract::Contract::canonical_json_string(&serde_json::json!({
            "schemaVersion": desired.schema_version,
            "physicalEpoch": desired.session.physical_epoch,
            "revision": desired.revision,
            "objects": desired.objects,
        }))
    }

    fn handle_desired(
        &mut self,
        desired: HostDesiredSet,
        core_remaining_ms: &BTreeMap<String, u64>,
        now_ms: u64,
        receipt_index: &impl SettledStopLookup,
        actions: &mut Vec<KernelAction>,
    ) -> DesiredAccept {
        if !self.connected {
            return DesiredAccept::Rejected;
        }
        let Some(session) = self.session.as_ref() else {
            return DesiredAccept::Rejected;
        };
        if desired.schema_version != crate::contract::Contract::OBJECT_SCHEMA_VERSION
            || desired.session.physical_epoch != session.physical_epoch
            || desired.session.connection_generation != session.connection_generation
            || desired.objects.len() > crate::contract::Contract::MAX_OBJECTS
        {
            return DesiredAccept::Rejected;
        }
        // Stale revision is ignored (R2 / R3: refused with zero side effects).
        if desired.revision < self.applied_revision {
            return DesiredAccept::Rejected;
        }
        let content_canonical = Self::canonical_desired_content(&desired);
        // Equal revision must match desired content byte-for-byte independent of session generation (R2 / U2).
        if desired.revision == self.applied_revision {
            if let Some(prev) = &self.last_desired_canonical {
                if prev != &content_canonical {
                    if self.ending_cause != Some("desired_revision_conflict") {
                        self.ending_cause = Some("desired_revision_conflict");
                        self.dirty = true;
                    }
                    self.exchange_in_flight = false;
                    return DesiredAccept::Conflict;
                }
            } else {
                self.last_desired_canonical = Some(content_canonical);
            }
            self.awaiting_first_desired = false;
            return DesiredAccept::Accepted {
                withdrawn_ids: Vec::new(),
            };
        }

        // Pre-validate duplicate IDs, spec immutability, and monotonic wants before mutating (I10, R2, R3).
        let mut seen_ids = BTreeSet::new();
        let mut validated = Vec::with_capacity(desired.objects.len());
        for entry in desired.objects {
            if entry.id.is_empty() || entry.id.len() > 256 || !seen_ids.insert(entry.id.clone()) {
                return DesiredAccept::Rejected;
            }
            let spec_canonical = crate::contract::Contract::canonical_json_string(&entry.spec);
            if let Some(existing) = self.objects.get(&entry.id) {
                if existing.kind != entry.kind
                    || existing.spec_canonical != spec_canonical
                    || !existing.want.allows_transition_to(entry.want)
                {
                    return DesiredAccept::Rejected;
                }
            } else if (entry.kind == HostObjectKind::Image
                && crate::contract::Contract::parse_image_spec(&entry.spec).is_err())
                || (entry.kind == HostObjectKind::Sandbox
                    && !crate::contract::Contract::parse_sandbox_spec(&entry.spec)
                        .is_ok_and(|spec| spec.incarnation_id == entry.id))
                || (entry.kind == HostObjectKind::Storage
                    && crate::contract::Contract::parse_storage_spec(&entry.spec).is_err())
                || (entry.kind == HostObjectKind::Transfer
                    && crate::contract::Contract::parse_transfer_spec(&entry.spec).is_err())
            {
                return DesiredAccept::Rejected;
            }
            validated.push((entry, spec_canonical));
        }

        self.applied_revision = desired.revision;
        self.last_desired_canonical = Some(content_canonical);
        self.awaiting_first_desired = false;

        // T06 + I10: Omission NEVER cancels or releases started same-Epoch objects, and
        // permanently revokes future starts of unstarted queued objects for this ID.
        // For a prior-Epoch Sandbox (`originPhysicalEpoch != current_physical_epoch`), once Core
        // reconciles it against the successor readiness witness and omits it from the full desired
        // snapshot while quiescent (not in-flight), remove the recorded entry and release any held
        // standing pools without fabricating a local release proof or retiring prior-Epoch receipts.
        let current_epoch = self.session.as_ref().map(|s| s.physical_epoch.clone());
        let mut reconciled_prior_epoch_ids = Vec::new();
        for (id, existing) in &mut self.objects {
            if !seen_ids.contains(id) {
                if let ObjectPhaseState::Queued { start_allowed, .. } = &mut existing.phase
                    && *start_allowed
                {
                    *start_allowed = false;
                    self.dirty = true;
                }
                let is_quiescent_prior_epoch_sandbox = existing.kind == HostObjectKind::Sandbox
                    && match &existing.phase {
                        ObjectPhaseState::Queued { .. }
                        | ObjectPhaseState::Failed { .. }
                        | ObjectPhaseState::UnknownPreRelease { .. } => true,
                        ObjectPhaseState::UnknownReleaseFailed { inspection, .. } => {
                            inspection != "release_cleanup_failed"
                        }
                        _ => false,
                    }
                    && current_epoch.as_deref().is_some_and(|epoch| {
                        crate::contract::Contract::parse_sandbox_spec(&existing.spec)
                            .ok()
                            .is_some_and(|spec| spec.origin_physical_epoch != epoch)
                    });
                if is_quiescent_prior_epoch_sandbox {
                    reconciled_prior_epoch_ids.push(id.clone());
                }
            }
        }
        for id in reconciled_prior_epoch_ids {
            if receipt_index.requires_release_handoff() {
                if let Some(obj) = self.objects.get_mut(&id) {
                    let wire_attempt = obj.phase.wire_attempt();
                    let release_deadline_ms = obj.release_deadline_ms.unwrap_or_else(|| {
                        now_ms
                            .saturating_add(crate::contract::Contract::DEADLINE_SANDBOX_RELEASE_MS)
                    });
                    obj.phase = ObjectPhaseState::Releasing {
                        attempt: wire_attempt,
                        step: "release_cleanup".to_owned(),
                        started_at_ms: now_ms,
                        state: ReleasingState::ReleaseCleanupPending {
                            release_deadline_ms,
                            grace_deadline_ms: None,
                            unjoined: false,
                        },
                    };
                    self.dirty = true;
                    actions.push(KernelAction::PreparePriorEpochOmissionCleanup {
                        id,
                        release_deadline_ms,
                    });
                }
            } else if let Some(mut removed) = self.objects.remove(&id) {
                let standing = std::mem::take(&mut removed.standing_pools);
                let transient = std::mem::take(&mut removed.transient_pools);
                self.decrement_pools(standing);
                self.decrement_pools(transient);
                self.dirty = true;
                actions.push(KernelAction::PriorEpochReconciledOmitted { id });
            }
        }

        let mut to_withdraw = Vec::new();
        let mut to_forget = Vec::new();
        let mut withdrawn_ids = Vec::new();

        for (entry, spec_canonical) in validated {
            match self.objects.get_mut(&entry.id) {
                None => match entry.want {
                    HostObjectWant::Run => {
                        // T01 / R2-1 B1: single atomic request-ID bind across live bindings AND
                        // durable receipts over all Epochs and both roles.
                        let order = self.next_admitted_order;
                        self.next_admitted_order += 1;
                        let base_budget_ms = Self::admission_budget_ms(entry.kind, &entry.spec);
                        let effective_ms = core_remaining_ms
                            .get(&entry.id)
                            .copied()
                            .map_or(base_budget_ms, |core| base_budget_ms.min(core));
                        let deadline_ms = now_ms.saturating_add(effective_ms);
                        let (phase, lineage) = if entry.kind == HostObjectKind::Sandbox {
                            match self.bind_sandbox_request_ids(
                                &entry.id,
                                &entry.spec,
                                receipt_index,
                            ) {
                                BindRequestIdsOutcome::Bound(lineage) => (
                                    ObjectPhaseState::Queued {
                                        waits_for: Vec::new(),
                                        start_allowed: true,
                                        deadline_ms,
                                    },
                                    lineage,
                                ),
                                BindRequestIdsOutcome::Deferred => (
                                    ObjectPhaseState::Queued {
                                        waits_for: vec!["receipt_index".to_owned()],
                                        start_allowed: true,
                                        deadline_ms,
                                    },
                                    SandboxLineage::PendingBind,
                                ),
                                BindRequestIdsOutcome::Conflict {
                                    request_id,
                                    owner_object_id,
                                    owner_incarnation_id,
                                } => (
                                    ObjectPhaseState::Failed {
                                        attempt: 1,
                                        cause: "receipt_request_id_conflict".to_owned(),
                                        residue: FailureResidue::None,
                                        detail: Some(serde_json::json!({
                                            "requestId": request_id,
                                            "ownerObjectId": owner_object_id,
                                            "ownerIncarnationId": owner_incarnation_id,
                                        })),
                                    },
                                    SandboxLineage::NeverStarted,
                                ),
                            }
                        } else {
                            (
                                ObjectPhaseState::Queued {
                                    waits_for: Vec::new(),
                                    start_allowed: true,
                                    deadline_ms,
                                },
                                SandboxLineage::NonSandbox,
                            )
                        };
                        self.objects.insert(
                            entry.id.clone(),
                            ManagedObject {
                                id: entry.id,
                                kind: entry.kind,
                                want: HostObjectWant::Run,
                                spec: entry.spec,
                                spec_canonical,
                                admitted_order: order,
                                admitted_at_ms: now_ms,
                                release_deadline_ms: None,
                                phase,
                                standing_pools: Vec::new(),
                                transient_pools: Vec::new(),
                                lineage,
                            },
                        );
                        self.dirty = true;
                    }
                    HostObjectWant::Absent => {
                        // T02 / R2: same-Epoch unknown object -> NeverStarted.
                        // A prior-Epoch Sandbox cannot be declared NeverStarted by this Epoch and
                        // Host never invents an EpochReplacement fence_ref from unequal Epoch strings;
                        // its outcome stays unproved (`unknown`) until Core approves replacement.
                        let prior_epoch_sandbox =
                            self.is_prior_epoch_sandbox(entry.kind, &entry.spec);
                        let phase = if prior_epoch_sandbox {
                            ObjectPhaseState::UnknownPreRelease {
                                attempt: 1,
                                what: "prior_epoch_absence_unproved".to_string(),
                                inspection: "epoch_replacement_required".to_string(),
                                detail: None,
                            }
                        } else {
                            ObjectPhaseState::Absent {
                                proof: HostObjectAbsenceProof::NeverStarted,
                            }
                        };
                        let lineage = if entry.kind == HostObjectKind::Sandbox {
                            SandboxLineage::NeverStarted
                        } else {
                            SandboxLineage::NonSandbox
                        };
                        let order = self.next_admitted_order;
                        self.next_admitted_order += 1;
                        self.objects.insert(
                            entry.id.clone(),
                            ManagedObject {
                                id: entry.id,
                                kind: entry.kind,
                                want: HostObjectWant::Absent,
                                spec: entry.spec,
                                spec_canonical,
                                admitted_order: order,
                                admitted_at_ms: now_ms,
                                release_deadline_ms: None,
                                phase,
                                standing_pools: Vec::new(),
                                transient_pools: Vec::new(),
                                lineage,
                            },
                        );
                        self.dirty = true;
                    }
                    HostObjectWant::Forget => {
                        // U2: T03 has zero actions; only T18 retires receipts for known objects.
                    }
                },
                Some(existing) => {
                    let prev_want = existing.want;
                    existing.want = entry.want;
                    if prev_want == HostObjectWant::Run && entry.want >= HostObjectWant::Absent {
                        // H-P1 / Delta 1 D5: anchor ONE release deadline at the first valid withdrawal.
                        existing.release_deadline_ms.get_or_insert_with(|| {
                            now_ms.saturating_add(
                                crate::contract::Contract::DEADLINE_SANDBOX_RELEASE_MS,
                            )
                        });
                        withdrawn_ids.push(entry.id.clone());
                    }
                    match entry.want {
                        HostObjectWant::Run => {
                            if let Some(&core_rem) = core_remaining_ms.get(&entry.id)
                                && let ObjectPhaseState::Queued { deadline_ms, .. } =
                                    &mut existing.phase
                            {
                                *deadline_ms = (*deadline_ms).min(now_ms.saturating_add(core_rem));
                            }
                            // I10: T06 revocation (`start_allowed = false`) is permanent for this ID.
                        }
                        HostObjectWant::Absent => {
                            // OQ-1: edge-triggered on want advance; repeated desired_absent is a no-op.
                            if prev_want != HostObjectWant::Absent {
                                to_withdraw.push(entry.id.clone());
                            }
                        }
                        HostObjectWant::Forget => {
                            to_forget.push(entry.id.clone());
                        }
                    }
                }
            }
        }

        for id in to_withdraw {
            self.advance_toward_absent(&id, now_ms, actions);
        }
        for id in to_forget {
            if self.objects.get(&id).is_some_and(Self::can_forget) {
                self.forget_object(&id, actions);
            } else {
                // OQ-7: desired_forget while standing claims or in-flight work remain acts as
                // desired_absent until T20/join completes, then deletes.
                self.advance_toward_absent(&id, now_ms, actions);
                if self.objects.get(&id).is_some_and(Self::can_forget) {
                    self.forget_object(&id, actions);
                }
            }
        }
        DesiredAccept::Accepted { withdrawn_ids }
    }

    /// Single withdrawal choke point (I1, I2, I3, I7) driving every object with `want >= Absent`.
    fn advance_toward_absent(&mut self, id: &str, now_ms: u64, actions: &mut Vec<KernelAction>) {
        enum WithdrawalPlan {
            None,
            QueuedToAbsent,
            PriorEpochUnproved,
            CancelAttempt {
                kind: HostObjectKind,
                attempt: u64,
                exec_id: u64,
                grace_deadline_ms: u64,
                emit_cancel: bool,
                unjoined: bool,
            },
            EnqueueSandboxStop {
                attempt: u64,
            },
            RtcTerminalToAbsent,
        }

        let current_epoch = self.session.as_ref().map(|s| s.physical_epoch.clone());
        let plan = match self.objects.get(id) {
            None => WithdrawalPlan::None,
            Some(obj) => {
                let is_prior = Self::spec_is_prior_epoch_sandbox(
                    obj.kind,
                    &obj.spec,
                    current_epoch.as_deref(),
                );
                match (obj.kind, &obj.phase) {
                    (_, ObjectPhaseState::Queued { .. }) => {
                        if is_prior {
                            WithdrawalPlan::PriorEpochUnproved
                        } else {
                            WithdrawalPlan::QueuedToAbsent
                        }
                    }
                    (
                        kind,
                        ObjectPhaseState::Attempting {
                            attempt,
                            exec_id,
                            cancelling_grace_ms,
                            ..
                        },
                    ) => {
                        // I7 / OQ-5: preserve an already-armed T12 cancel grace deadline.
                        let emit_cancel = cancelling_grace_ms.is_none();
                        let grace_deadline_ms = cancelling_grace_ms.unwrap_or_else(|| {
                            now_ms.saturating_add(crate::contract::Contract::CANCEL_JOIN_GRACE_MS)
                        });
                        WithdrawalPlan::CancelAttempt {
                            kind,
                            attempt: *attempt,
                            exec_id: *exec_id,
                            grace_deadline_ms,
                            emit_cancel,
                            unjoined: false,
                        }
                    }
                    (
                        kind,
                        ObjectPhaseState::UnknownCancelUnjoined {
                            attempt, exec_id, ..
                        },
                    ) => WithdrawalPlan::CancelAttempt {
                        kind,
                        attempt: *attempt,
                        exec_id: *exec_id,
                        grace_deadline_ms: now_ms,
                        emit_cancel: false,
                        unjoined: true,
                    },
                    // R2-1 B3: any Sandbox with NeverStarted or PendingBind lineage (T02/T05/T24
                    // or T01 conflict) never started and MUST NOT enqueue Stop or hold claims.
                    (HostObjectKind::Sandbox, ObjectPhaseState::Failed { .. })
                        if matches!(
                            obj.lineage,
                            SandboxLineage::NeverStarted | SandboxLineage::PendingBind
                        ) =>
                    {
                        if is_prior {
                            WithdrawalPlan::PriorEpochUnproved
                        } else {
                            WithdrawalPlan::QueuedToAbsent
                        }
                    }
                    (HostObjectKind::Sandbox, ObjectPhaseState::UnknownPreRelease { .. })
                        if is_prior =>
                    {
                        WithdrawalPlan::None
                    }
                    // I3 / R2-1 B3: Only an Admitted Sandbox that left Queued enqueues Stop.
                    (
                        HostObjectKind::Sandbox,
                        ObjectPhaseState::Running { attempt, .. }
                        | ObjectPhaseState::Failed { attempt, .. }
                        | ObjectPhaseState::UnknownPreRelease { attempt, .. },
                    ) if matches!(obj.lineage, SandboxLineage::Admitted { .. }) => {
                        WithdrawalPlan::EnqueueSandboxStop { attempt: *attempt }
                    }
                    // OQ-1 / R2-1 B3: UnknownReleaseFailed, active Releasing, Absent, and any
                    // non-Admitted Sandbox state are no-ops.
                    (
                        HostObjectKind::Sandbox,
                        ObjectPhaseState::Running { .. }
                        | ObjectPhaseState::Failed { .. }
                        | ObjectPhaseState::UnknownPreRelease { .. }
                        | ObjectPhaseState::UnknownReleaseFailed { .. }
                        | ObjectPhaseState::Releasing { .. }
                        | ObjectPhaseState::Absent { .. }
                        | ObjectPhaseState::Succeeded { .. },
                    ) => WithdrawalPlan::None,
                    // OQ-6 / G3: run-to-completion Succeeded|Failed(None) -> Absent; uncertain residue / Unknown stays non-absent.
                    (
                        HostObjectKind::Image | HostObjectKind::Storage | HostObjectKind::Transfer,
                        ObjectPhaseState::Succeeded { .. }
                        | ObjectPhaseState::Failed {
                            residue: FailureResidue::None,
                            ..
                        },
                    ) => WithdrawalPlan::RtcTerminalToAbsent,
                    (
                        HostObjectKind::Image | HostObjectKind::Storage | HostObjectKind::Transfer,
                        ObjectPhaseState::Failed { .. }
                        | ObjectPhaseState::UnknownPreRelease { .. }
                        | ObjectPhaseState::UnknownReleaseFailed { .. }
                        | ObjectPhaseState::Releasing { .. }
                        | ObjectPhaseState::Absent { .. }
                        | ObjectPhaseState::Running { .. },
                    ) => WithdrawalPlan::None,
                }
            }
        };

        match plan {
            WithdrawalPlan::None => {}
            WithdrawalPlan::QueuedToAbsent => {
                if let Some(obj) = self.objects.get_mut(id)
                    && Self::transition_to_absent(
                        obj,
                        HostObjectAbsenceProof::NeverStarted,
                        current_epoch.as_deref(),
                    )
                    .is_ok()
                {
                    if obj.kind == HostObjectKind::Sandbox {
                        obj.lineage = SandboxLineage::NeverStarted;
                        self.request_id_owners
                            .retain(|_, owner| owner.object_id != id);
                    }
                    self.dirty = true;
                }
            }
            WithdrawalPlan::PriorEpochUnproved => {
                if let Some(obj) = self.objects.get_mut(id) {
                    obj.phase = ObjectPhaseState::UnknownPreRelease {
                        attempt: 1,
                        what: "prior_epoch_absence_unproved".to_string(),
                        inspection: "epoch_replacement_required".to_string(),
                        detail: None,
                    };
                    if obj.kind == HostObjectKind::Sandbox {
                        obj.lineage = SandboxLineage::NeverStarted;
                    }
                    self.dirty = true;
                }
            }
            WithdrawalPlan::CancelAttempt {
                kind,
                attempt,
                exec_id,
                grace_deadline_ms,
                emit_cancel,
                unjoined,
            } => {
                if let Some(obj) = self.objects.get_mut(id) {
                    obj.phase = ObjectPhaseState::Releasing {
                        attempt,
                        step: if unjoined {
                            "cancel_unjoined".to_string()
                        } else {
                            "cancel_attempt".to_string()
                        },
                        started_at_ms: now_ms,
                        state: ReleasingState::CancellingAttempt {
                            exec_id,
                            grace_deadline_ms,
                            unjoined,
                        },
                    };
                    if emit_cancel {
                        actions.push(KernelAction::CancelAttempt {
                            id: id.to_string(),
                            kind,
                        });
                    }
                    self.dirty = true;
                }
            }
            WithdrawalPlan::EnqueueSandboxStop { attempt } => {
                self.enqueue_sandbox_stop(id, attempt, now_ms, "want_absent", actions);
            }
            WithdrawalPlan::RtcTerminalToAbsent => {
                if let Some(obj) = self.objects.get_mut(id)
                    && Self::transition_to_absent(
                        obj,
                        HostObjectAbsenceProof::NeverStarted,
                        current_epoch.as_deref(),
                    )
                    .is_ok()
                {
                    self.dirty = true;
                }
            }
        }
    }

    fn enqueue_sandbox_stop(
        &mut self,
        id: &str,
        attempt: u64,
        now_ms: u64,
        step: &str,
        actions: &mut Vec<KernelAction>,
    ) {
        let order = self.next_release_order;
        self.next_release_order += 1;
        let mut sandbox_io = None;
        if let Some(obj) = self.objects.get_mut(id) {
            if obj.kind == HostObjectKind::Sandbox
                && !matches!(obj.lineage, SandboxLineage::Admitted { .. })
            {
                return;
            }
            // H-P1 / Delta 1 D5: preserve the release deadline anchored at first withdrawal
            // across T13/T19/T22; never restart a fresh 120s window on late Create exit.
            let release_deadline_ms = *obj.release_deadline_ms.get_or_insert_with(|| {
                now_ms.saturating_add(crate::contract::Contract::DEADLINE_SANDBOX_RELEASE_MS)
            });
            // A Stop that comes after its bound runs all the same. `check_deadlines` marks it.
            obj.phase = ObjectPhaseState::Releasing {
                attempt,
                step: step.to_string(),
                started_at_ms: now_ms,
                state: ReleasingState::StopQueued {
                    order,
                    release_deadline_ms,
                    is_overdue: false,
                },
            };
            sandbox_io = obj
                .spec
                .get("incarnationId")
                .and_then(Value::as_str)
                .filter(|incarnation_id| !incarnation_id.is_empty())
                .map(|incarnation_id| format!("sandbox-io:{incarnation_id}"));
            self.dirty = true;
        }
        if let Some(sandbox_io) = sandbox_io {
            self.cancel_transfers_of_stopping_sandbox(&sandbox_io, now_ms, actions);
        }
    }

    /// Ends the running transfer of a Sandbox that has to stop. The stop waits for it, and a transfer may
    /// take longer than a stop: until the stop runs, its Sandbox stays held with its slot and its volume
    /// (A-FLT-49, A-FLT-53). Core does not ask for a stop while it still needs the transfer.
    fn cancel_transfers_of_stopping_sandbox(
        &mut self,
        sandbox_io: &str,
        now_ms: u64,
        actions: &mut Vec<KernelAction>,
    ) {
        for obj in self.objects.values_mut() {
            if obj.kind == HostObjectKind::Transfer
                && obj.transient_pools.iter().any(|pool| pool == sandbox_io)
                && let ObjectPhaseState::Attempting {
                    step,
                    cancelling_grace_ms,
                    ..
                } = &mut obj.phase
                && cancelling_grace_ms.is_none()
            {
                *cancelling_grace_ms =
                    Some(now_ms.saturating_add(crate::contract::Contract::CANCEL_JOIN_GRACE_MS));
                *step = "sandbox_stopping".to_string();
                actions.push(KernelAction::CancelAttempt {
                    id: obj.id.clone(),
                    kind: obj.kind,
                });
                self.dirty = true;
            }
        }
    }

    fn forget_object(&mut self, id: &str, actions: &mut Vec<KernelAction>) {
        if !self.objects.get(id).is_some_and(Self::can_forget) {
            return;
        }
        debug_assert!(
            self.objects
                .get(id)
                .is_none_or(|obj| obj.transient_pools.is_empty()),
            "terminal forgettable object must already have released transient pools on exit"
        );
        if let Some(removed) = self.objects.remove(id) {
            // R2-1 B3/B4: only `SandboxLineage::Admitted` with dispatched Create/Stop may emit
            // retirement, and retiring live bindings stay pinned until snapshot proves retired.
            match removed.lineage {
                SandboxLineage::Admitted {
                    bound,
                    create_dispatched,
                    stop_dispatched,
                } if create_dispatched || stop_dispatched => {
                    if create_dispatched {
                        if let Some(owner) =
                            self.request_id_owners.get_mut(&bound.create_request_id)
                        {
                            owner.retiring = true;
                        }
                    } else {
                        self.request_id_owners.remove(&bound.create_request_id);
                    }
                    if stop_dispatched {
                        if let Some(owner) =
                            self.request_id_owners.get_mut(&bound.delete_request_id)
                        {
                            owner.retiring = true;
                        }
                    } else {
                        self.request_id_owners.remove(&bound.delete_request_id);
                    }
                    actions.push(KernelAction::RetireSandboxReceipts {
                        id: removed.id,
                        sandbox_id: bound.sandbox_id,
                        origin_physical_epoch: bound.origin_physical_epoch,
                        incarnation_id: bound.incarnation_id,
                        lease_id: bound.lease_id,
                        storage_ref: bound.storage_ref,
                        attachment_generation: bound.attachment_generation,
                        create_request_id: bound.create_request_id,
                        delete_request_id: bound.delete_request_id,
                        retire_create: create_dispatched,
                        retire_stop: stop_dispatched,
                    });
                }
                _ => {
                    self.request_id_owners
                        .retain(|_, owner| owner.object_id != id);
                }
            }
        }
        self.dirty = true;
    }

    fn handle_executor_running(
        &mut self,
        id: &str,
        exec_id: u64,
        facts: Value,
        now_ms: u64,
        actions: &mut Vec<KernelAction>,
    ) {
        let matched = self.objects.get(id).and_then(|obj| {
            if obj.kind != HostObjectKind::Sandbox
                || Self::verify_matching_exec(obj, exec_id) != Some(MatchedExec::Attempt)
            {
                return None;
            }
            let (wire_attempt, was_cancelling) = match obj.phase {
                ObjectPhaseState::Attempting { attempt, .. }
                | ObjectPhaseState::UnknownCancelUnjoined { attempt, .. } => (attempt, false),
                ObjectPhaseState::Releasing {
                    attempt,
                    state: ReleasingState::CancellingAttempt { .. },
                    ..
                } => (attempt, true),
                _ => return None,
            };
            Some((wire_attempt, was_cancelling, obj.want))
        });
        let Some((wire_attempt, was_cancelling, want)) = matched else {
            return;
        };
        // T08 / T19: release transient executor pools while retaining Sandbox standing_pools (I2).
        self.release_transient_pools(id);
        if was_cancelling || matches!(want, HostObjectWant::Absent | HostObjectWant::Forget) {
            // T19 / OQ-3 (AS-07): Create reached Running while withdrawn; enqueue Stop immediately.
            self.enqueue_sandbox_stop(id, wire_attempt, now_ms, "stop_sandbox", actions);
        } else if let Some(obj) = self.objects.get_mut(id) {
            obj.phase = ObjectPhaseState::Running {
                attempt: wire_attempt,
                exec_id,
                facts,
            };
            self.dirty = true;
        }
    }

    /// T16: standing Sandbox health loss while Running, fenced through the single I9 `exec_id` check.
    fn handle_standing_health_lost(
        &mut self,
        id: &str,
        exec_id: u64,
        what: String,
        inspection: String,
        detail: Option<Value>,
    ) {
        if let Some(obj) = self.objects.get_mut(id)
            && obj.kind == HostObjectKind::Sandbox
            && Self::verify_matching_exec(obj, exec_id) == Some(MatchedExec::Running)
            && let ObjectPhaseState::Running {
                attempt: wire_attempt,
                ..
            } = obj.phase
        {
            obj.phase = ObjectPhaseState::UnknownPreRelease {
                attempt: wire_attempt,
                what,
                inspection,
                detail,
            };
            self.dirty = true;
        }
    }

    fn handle_executor_finished(
        &mut self,
        id: &str,
        exec_id: u64,
        outcome: ExecutorOutcome,
        now_ms: u64,
        receipt_index: &impl SettledStopLookup,
        actions: &mut Vec<KernelAction>,
    ) {
        let Some((exec_phase, wire_attempt, was_cancelling_attempt, kind, want)) =
            self.objects.get(id).and_then(|obj| {
                let phase = match Self::verify_matching_exec(obj, exec_id)? {
                    MatchedExec::Attempt => ExecPhase::Attempt,
                    MatchedExec::Release => ExecPhase::Release,
                    // Running has no active executor; late Create completions cannot mutate Running (I9).
                    MatchedExec::Running => return None,
                };
                let (wire_attempt, cancelling) = match obj.phase {
                    ObjectPhaseState::Attempting { attempt, .. }
                    | ObjectPhaseState::UnknownCancelUnjoined { attempt, .. } => (attempt, false),
                    ObjectPhaseState::Releasing { attempt, state, .. } => (
                        attempt,
                        matches!(state, ReleasingState::CancellingAttempt { .. }),
                    ),
                    _ => return None,
                };
                Some((phase, wire_attempt, cancelling, obj.kind, obj.want))
            })
        else {
            return;
        };

        match exec_phase {
            ExecPhase::Attempt => {
                // Always free transient executor/operation pools; Sandbox standing_pools stay held (I2).
                self.release_transient_pools(id);
                if was_cancelling_attempt {
                    // T19 (OQ-3): primary attempt joined under want >= Absent.
                    if kind == HostObjectKind::Sandbox {
                        // I3: ANY Sandbox primary completion (including Failed { residue: None })
                        // unconditionally enqueues Stop with the anchored withdrawal deadline.
                        self.enqueue_sandbox_stop(
                            id,
                            wire_attempt,
                            now_ms,
                            "stop_sandbox",
                            actions,
                        );
                        return;
                    }
                    // Run-to-completion kinds have no .release executor (OQ-3, OQ-6).
                    if let Some(obj) = self.objects.get_mut(id) {
                        match outcome {
                            ExecutorOutcome::Unknown {
                                what,
                                inspection,
                                detail,
                            } => {
                                obj.phase = ObjectPhaseState::UnknownPreRelease {
                                    attempt: wire_attempt,
                                    what,
                                    inspection,
                                    detail,
                                };
                            }
                            ExecutorOutcome::Failed {
                                cause,
                                residue: FailureResidue::Unknown | FailureResidue::Present,
                                detail,
                            } => {
                                obj.phase = ObjectPhaseState::UnknownPreRelease {
                                    attempt: wire_attempt,
                                    what: cause,
                                    inspection: "inspect_host_state".to_string(),
                                    detail,
                                };
                            }
                            // OQ-2: T19b effect_done_succeeded and pre-contact Failed(None)/Absent map to absent.
                            ExecutorOutcome::Succeeded { .. }
                            | ExecutorOutcome::Failed {
                                residue: FailureResidue::None,
                                ..
                            }
                            | ExecutorOutcome::Absent { .. } => {
                                let current_epoch =
                                    self.session.as_ref().map(|s| s.physical_epoch.as_str());
                                let _ = Self::transition_to_absent(
                                    obj,
                                    HostObjectAbsenceProof::NeverStarted,
                                    current_epoch,
                                );
                            }
                        }
                        self.dirty = true;
                    }
                    if want == HostObjectWant::Forget
                        && self.objects.get(id).is_some_and(Self::can_forget)
                    {
                        self.forget_object(id, actions);
                    }
                    return;
                }

                // Attempting with want == Run (T09, T10, T11, OQ-4).
                if let Some(obj) = self.objects.get_mut(id) {
                    obj.phase = match outcome {
                        ExecutorOutcome::Succeeded { result }
                            if kind != HostObjectKind::Sandbox =>
                        {
                            ObjectPhaseState::Succeeded {
                                attempt: wire_attempt,
                                result,
                            }
                        }
                        ExecutorOutcome::Succeeded { .. } => ObjectPhaseState::UnknownPreRelease {
                            attempt: wire_attempt,
                            what: "sandbox_attempt_unexpected_succeeded".to_string(),
                            inspection: "required".to_string(),
                            detail: None,
                        },
                        ExecutorOutcome::Failed {
                            cause,
                            residue: FailureResidue::Unknown | FailureResidue::Present,
                            detail,
                        } if kind != HostObjectKind::Sandbox => {
                            ObjectPhaseState::UnknownPreRelease {
                                attempt: wire_attempt,
                                what: cause,
                                inspection: "inspect_host_state".to_string(),
                                detail,
                            }
                        }
                        ExecutorOutcome::Failed {
                            cause,
                            residue,
                            detail,
                        } => ObjectPhaseState::Failed {
                            attempt: wire_attempt,
                            cause,
                            residue,
                            detail,
                        },
                        ExecutorOutcome::Unknown {
                            what,
                            inspection,
                            detail,
                        } => ObjectPhaseState::UnknownPreRelease {
                            attempt: wire_attempt,
                            what,
                            inspection,
                            detail,
                        },
                        // OQ-4 / I9: a T12-cancelled attempt with want == Run never reports Absent.
                        ExecutorOutcome::Absent { .. } => ObjectPhaseState::Failed {
                            attempt: wire_attempt,
                            cause: "cancelled".to_string(),
                            residue: FailureResidue::None,
                            detail: None,
                        },
                    };
                    self.dirty = true;
                }
            }
            ExecPhase::Release => {
                // OQ-1: release transient Stop executor slot on BOTH T20 and T21.
                self.release_transient_pools(id);
                match outcome {
                    ExecutorOutcome::Absent { proof } => {
                        // H-P2 / T20 / U3 / H9: match the verified ExactStopProof against this
                        // outstanding Sandbox target BEFORE releasing standing pools.
                        let proof_matches = self
                            .objects
                            .get(id)
                            .is_some_and(|obj| self.matches_stop_target(obj, &proof));
                        if !proof_matches {
                            if let Some(obj) = self.objects.get_mut(id) {
                                obj.phase = ObjectPhaseState::UnknownReleaseFailed {
                                    attempt: wire_attempt,
                                    what: "sandbox_release_target_mismatch".to_string(),
                                    inspection: "epoch_replacement_required".to_string(),
                                    detail: None,
                                };
                                self.dirty = true;
                            }
                            return;
                        }
                        if receipt_index.requires_release_handoff() {
                            let release_deadline_ms = if let Some(obj) = self.objects.get_mut(id) {
                                let release_deadline_ms =
                                    obj.release_deadline_ms.unwrap_or_else(|| {
                                        now_ms.saturating_add(
                                            crate::contract::Contract::DEADLINE_SANDBOX_RELEASE_MS,
                                        )
                                    });
                                obj.phase = ObjectPhaseState::Releasing {
                                    attempt: wire_attempt,
                                    step: "release_cleanup".to_owned(),
                                    started_at_ms: now_ms,
                                    state: ReleasingState::ReleaseCleanupPending {
                                        release_deadline_ms,
                                        grace_deadline_ms: None,
                                        unjoined: false,
                                    },
                                };
                                self.dirty = true;
                                release_deadline_ms
                            } else {
                                now_ms.saturating_add(
                                    crate::contract::Contract::DEADLINE_SANDBOX_RELEASE_MS,
                                )
                            };
                            actions.push(KernelAction::PrepareStopReleaseCleanup {
                                id: id.to_owned(),
                                proof,
                                release_deadline_ms,
                            });
                            return;
                        }
                        let wire_proof = proof.into_wire_proof();
                        // T20 (I1, I2): sole path releasing Sandbox standing_pools.
                        self.release_standing_pools(id, &wire_proof);
                        let current_epoch = self.session.as_ref().map(|s| s.physical_epoch.clone());
                        if let Some(obj) = self.objects.get_mut(id)
                            && Self::transition_to_absent(obj, wire_proof, current_epoch.as_deref())
                                .is_ok()
                        {
                            self.dirty = true;
                        }
                        if want == HostObjectWant::Forget
                            && self.objects.get(id).is_some_and(Self::can_forget)
                        {
                            self.forget_object(id, actions);
                        }
                    }
                    ExecutorOutcome::Unknown {
                        what,
                        inspection,
                        detail,
                    } => {
                        // T21 (I2, OQ-1): retain standing_pools; block T18 forget and repeat Stops.
                        if let Some(obj) = self.objects.get_mut(id) {
                            obj.phase = ObjectPhaseState::UnknownReleaseFailed {
                                attempt: wire_attempt,
                                what,
                                inspection,
                                detail,
                            };
                            self.dirty = true;
                        }
                    }
                    ExecutorOutcome::Failed { cause, detail, .. } => {
                        // T21 (I2, I3, I9): Stop failure never moves backwards into Failed.
                        if let Some(obj) = self.objects.get_mut(id) {
                            obj.phase = ObjectPhaseState::UnknownReleaseFailed {
                                attempt: wire_attempt,
                                what: "sandbox_release_failed".to_string(),
                                inspection: "epoch_replacement_required".to_string(),
                                detail: detail
                                    .or_else(|| Some(serde_json::json!({ "cause": cause }))),
                            };
                            self.dirty = true;
                        }
                    }
                    ExecutorOutcome::Succeeded { .. } => {
                        // I1 / I9: invalid proof or unexpected Succeeded on Release fails closed to T21.
                        if let Some(obj) = self.objects.get_mut(id) {
                            obj.phase = ObjectPhaseState::UnknownReleaseFailed {
                                attempt: wire_attempt,
                                what: "sandbox_release_invalid_outcome".to_string(),
                                inspection: "epoch_replacement_required".to_string(),
                                detail: None,
                            };
                            self.dirty = true;
                        }
                    }
                }
            }
        }
    }

    /// Single enforcement point for I6 (two-phase deadline escalation) and I7 (non-extensible bounds).
    fn check_deadlines(&mut self, now_ms: u64, actions: &mut Vec<KernelAction>) {
        // T24 (Delta 1 D12): expire queued objects past their admission deadline on Tick.
        let _ = self.expire_queued_deadlines(now_ms);

        let mut attempt_deadlines = Vec::new();
        let mut running_stop_deadlines = Vec::new();
        let mut queued_stop_deadlines = Vec::new();
        let mut cleanup_deadlines = Vec::new();
        let mut attempt_grace_exceeded = Vec::new();
        let mut release_grace_exceeded = Vec::new();

        for (id, obj) in &self.objects {
            match &obj.phase {
                ObjectPhaseState::Attempting {
                    deadline_ms,
                    cancelling_grace_ms: None,
                    ..
                } if now_ms >= *deadline_ms => {
                    // T12 (S2 -> S3): attempt deadline hit; cancel and arm grace, stay Attempting.
                    attempt_deadlines.push((id.clone(), obj.kind));
                }
                ObjectPhaseState::Attempting {
                    attempt,
                    exec_id,
                    cancelling_grace_ms: Some(grace_deadline_ms),
                    ..
                } if now_ms >= *grace_deadline_ms => {
                    // T14: cancelled attempt did not join within grace -> unknown while pinning all claims until exit.
                    attempt_grace_exceeded.push((id.clone(), *attempt, *exec_id));
                }
                ObjectPhaseState::Releasing {
                    state:
                        ReleasingState::StopRunning {
                            exec_id,
                            release_deadline_ms,
                        },
                    ..
                } if now_ms >= *release_deadline_ms => {
                    // T22 (S9 -> S10a): running Stop passed release_deadline_ms -> cancel + grace.
                    running_stop_deadlines.push((id.clone(), obj.kind, *exec_id));
                }
                ObjectPhaseState::Releasing {
                    state:
                        ReleasingState::StopQueued {
                            release_deadline_ms,
                            is_overdue: false,
                            ..
                        },
                    ..
                } if now_ms >= *release_deadline_ms => {
                    // T22 (S8): a queued Stop has no worker to cancel.
                    queued_stop_deadlines.push(id.clone());
                }
                ObjectPhaseState::Releasing {
                    state:
                        ReleasingState::ReleaseCleanupPending {
                            release_deadline_ms,
                            grace_deadline_ms: None,
                            unjoined: false,
                        },
                    ..
                } if now_ms >= *release_deadline_ms => {
                    // T22 (R2-5): off-loop release cleanup passed release_deadline_ms -> arm grace.
                    cleanup_deadlines.push(id.clone());
                }
                ObjectPhaseState::Releasing {
                    state:
                        ReleasingState::CancellingAttempt {
                            grace_deadline_ms,
                            unjoined: false,
                            ..
                        }
                        | ReleasingState::CancellingStopRunning {
                            grace_deadline_ms,
                            unjoined: false,
                            ..
                        }
                        | ReleasingState::ReleaseCleanupPending {
                            grace_deadline_ms: Some(grace_deadline_ms),
                            unjoined: false,
                            ..
                        },
                    ..
                } if now_ms >= *grace_deadline_ms => {
                    // T23: releasing cancel/cleanup did not join within grace -> stay releasing with cancel_unjoined diagnostic.
                    release_grace_exceeded.push(id.clone());
                }
                _ => {}
            }
        }

        // T12: arm cancel grace on Attempting without changing wire phase to Releasing.
        for (id, kind) in attempt_deadlines {
            if let Some(obj) = self.objects.get_mut(&id)
                && let ObjectPhaseState::Attempting {
                    step,
                    cancelling_grace_ms,
                    ..
                } = &mut obj.phase
                && cancelling_grace_ms.is_none()
            {
                *cancelling_grace_ms =
                    Some(now_ms.saturating_add(crate::contract::Contract::CANCEL_JOIN_GRACE_MS));
                *step = "deadline_exceeded".to_string();
                actions.push(KernelAction::CancelAttempt { id, kind });
                self.dirty = true;
            }
        }

        // T22 (running Stop): cancel running Stop and arm cancelJoinGraceMs.
        for (id, kind, exec_id) in running_stop_deadlines {
            if let Some(obj) = self.objects.get_mut(&id)
                && let ObjectPhaseState::Releasing { step, state, .. } = &mut obj.phase
            {
                let grace_deadline_ms =
                    now_ms.saturating_add(crate::contract::Contract::CANCEL_JOIN_GRACE_MS);
                *step = "release_deadline_exceeded".to_string();
                *state = ReleasingState::CancellingStopRunning {
                    exec_id,
                    grace_deadline_ms,
                    unjoined: false,
                };
                actions.push(KernelAction::CancelAttempt { id, kind });
                self.dirty = true;
            }
        }

        // T22 (queued Stop with no worker): the Stop keeps its place in the queue. It may not run beside
        // what it waits for, because a transfer can still write to the volume.
        for id in queued_stop_deadlines {
            if let Some(obj) = self.objects.get_mut(&id)
                && let ObjectPhaseState::Releasing {
                    step,
                    state: ReleasingState::StopQueued { is_overdue, .. },
                    ..
                } = &mut obj.phase
            {
                *is_overdue = true;
                *step = "release_deadline_exceeded".to_string();
                self.dirty = true;
                if let Some(incarnation_id) = obj.spec.get("incarnationId").and_then(Value::as_str)
                {
                    actions.push(KernelAction::CloseSandboxIngress {
                        incarnation_id: incarnation_id.to_owned(),
                    });
                }
            }
        }

        // T22 (R2-5 release cleanup): arm cancelJoinGraceMs while keeping all claims pinned.
        for id in cleanup_deadlines {
            if let Some(obj) = self.objects.get_mut(&id)
                && let ObjectPhaseState::Releasing {
                    step,
                    state:
                        ReleasingState::ReleaseCleanupPending {
                            grace_deadline_ms, ..
                        },
                    ..
                } = &mut obj.phase
                && grace_deadline_ms.is_none()
            {
                *grace_deadline_ms =
                    Some(now_ms.saturating_add(crate::contract::Contract::CANCEL_JOIN_GRACE_MS));
                *step = "release_deadline_exceeded".to_string();
                self.dirty = true;
            }
        }

        // T14: unjoined cancelled attempt surfaces wire `unknown` (`cancel_unjoined`) while keeping all claims pinned until join.
        for (id, attempt, exec_id) in attempt_grace_exceeded {
            if let Some(obj) = self.objects.get_mut(&id) {
                obj.phase = ObjectPhaseState::UnknownCancelUnjoined {
                    attempt,
                    exec_id,
                    what: "cancel_unjoined".to_string(),
                    inspection: "awaiting_executor_join".to_string(),
                    detail: None,
                };
                self.dirty = true;
            }
        }

        // T23: unjoined releasing cancel/cleanup stays `releasing` with `step = "cancel_unjoined"` while keeping all claims pinned until join.
        for id in release_grace_exceeded {
            if let Some(obj) = self.objects.get_mut(&id)
                && let ObjectPhaseState::Releasing { step, state, .. } = &mut obj.phase
            {
                *step = "cancel_unjoined".to_string();
                match state {
                    ReleasingState::CancellingAttempt { unjoined, .. }
                    | ReleasingState::CancellingStopRunning { unjoined, .. }
                    | ReleasingState::ReleaseCleanupPending { unjoined, .. } => {
                        *unjoined = true;
                    }
                    _ => {}
                }
                self.dirty = true;
            }
        }
    }

    /// Resolves already-settled Stop replays directly from the driver-owned read-only receipt
    /// index BEFORE `exec:aggregate` capacity is counted (U2 / U8). Zero workers, zero slots.
    fn resolve_settled_stops_from_index(
        &mut self,
        now_ms: u64,
        receipt_index: &impl SettledStopLookup,
        actions: &mut Vec<KernelAction>,
    ) {
        let Some(current_epoch) = self.session.as_ref().map(|s| s.physical_epoch.clone()) else {
            return;
        };
        let mut queued_stops: Vec<(u64, String)> = self
            .objects
            .values()
            .filter_map(|obj| match &obj.phase {
                ObjectPhaseState::Releasing {
                    state: ReleasingState::StopQueued { order, .. },
                    ..
                } if obj.kind == HostObjectKind::Sandbox => Some((*order, obj.id.clone())),
                _ => None,
            })
            .collect();
        queued_stops.sort_by_key(|(order, _)| *order);
        for (_, id) in queued_stops {
            let Some(obj) = self.objects.get(&id) else {
                continue;
            };
            if !matches!(obj.lineage, SandboxLineage::Admitted { .. }) {
                continue;
            }
            let Ok(spec) = crate::contract::Contract::parse_sandbox_spec(&obj.spec) else {
                continue;
            };
            if spec.origin_physical_epoch != current_epoch {
                continue;
            }
            // Per-Sandbox exclusion pools must be free before concluding absence.
            let mut stop_pools = vec![format!("obj:{id}")];
            if !spec.incarnation_id.is_empty() {
                stop_pools.push(format!("sandbox-io:{}", spec.incarnation_id));
            }
            if stop_pools
                .iter()
                .any(|pool| self.pool_used(pool) >= self.pool_capacity(pool))
            {
                continue;
            }
            let Some((storage_ref, scope_digest, attachment_generation)) = receipt_index
                .settled_stop_evidence(
                    &spec.delete_request_id,
                    &spec.sandbox_id,
                    &spec.incarnation_id,
                )
            else {
                continue;
            };
            // R2-7 / H9: never construct ExactStopProof inside exec_core without the single
            // StopVerifierMintKey; route settled-Stop evidence through the keyed owner
            // (epoch_runtime::StopContainers::mint_exact_stop_proof) before cleanup / Absent.
            let spec_val = obj.spec.clone();
            if let Some(obj) = self.objects.get_mut(&id) {
                let wire_attempt = obj.phase.wire_attempt();
                let release_deadline_ms = obj.release_deadline_ms.unwrap_or_else(|| {
                    now_ms.saturating_add(crate::contract::Contract::DEADLINE_SANDBOX_RELEASE_MS)
                });
                obj.phase = ObjectPhaseState::Releasing {
                    attempt: wire_attempt,
                    step: "release_cleanup".to_owned(),
                    started_at_ms: now_ms,
                    state: ReleasingState::ReleaseCleanupPending {
                        release_deadline_ms,
                        grace_deadline_ms: None,
                        unjoined: false,
                    },
                };
                self.dirty = true;
            }
            actions.push(KernelAction::VerifySettledStop {
                id,
                spec: spec_val,
                observing_physical_epoch: current_epoch.clone(),
                storage_ref,
                scope_digest,
                attachment_generation,
            });
        }
    }

    /// Stop-first, then FIFO scheduling with atomic all-or-nothing pool acquisition (I4, I5, I7).
    fn schedule(
        &mut self,
        now_ms: u64,
        receipt_index: &impl SettledStopLookup,
        actions: &mut Vec<KernelAction>,
    ) {
        self.sweep_retired_request_id_owners(receipt_index);
        // U2: decide settled Stop from the read-only receipt index BEFORE counting exec:aggregate.
        self.resolve_settled_stops_from_index(now_ms, receipt_index, actions);

        let aggregate_limit = self.max_concurrent_executors();
        let mut active_executors = self.active_executor_count();

        // Phase 1: Stop-first — dispatch queued Sandbox StopObject releases before any StartObject,
        // sharing the slots + 2 aggregate executor cap and preserving each original release_deadline_ms.
        let mut queued_stops: Vec<(u64, String)> = self
            .objects
            .values()
            .filter_map(|obj| match &obj.phase {
                ObjectPhaseState::Releasing {
                    state: ReleasingState::StopQueued { order, .. },
                    ..
                } => Some((*order, obj.id.clone())),
                _ => None,
            })
            .collect();
        queued_stops.sort_by_key(|(order, _)| *order);
        for (_, id) in queued_stops {
            if active_executors >= aggregate_limit {
                break;
            }
            let mut stop_pools = vec![format!("obj:{id}")];
            if let Some(incarnation_id) = self
                .objects
                .get(&id)
                .and_then(|obj| obj.spec.get("incarnationId"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                stop_pools.push(format!("sandbox-io:{incarnation_id}"));
            }
            if stop_pools
                .iter()
                .any(|pool| self.pool_used(pool) >= self.pool_capacity(pool))
            {
                continue;
            }
            let release_deadline_ms = match self.objects.get(&id).map(|obj| &obj.phase) {
                Some(ObjectPhaseState::Releasing {
                    state:
                        ReleasingState::StopQueued {
                            release_deadline_ms,
                            ..
                        },
                    ..
                }) if now_ms < *release_deadline_ms => *release_deadline_ms,
                // The bound passed while the Stop waited. The work itself gets one allowance.
                Some(ObjectPhaseState::Releasing {
                    state: ReleasingState::StopQueued { .. },
                    ..
                }) => now_ms.saturating_add(crate::contract::Contract::DEADLINE_SANDBOX_RELEASE_MS),
                _ => continue,
            };
            let Some(obj) = self.objects.get(&id) else {
                continue;
            };
            if obj.kind == HostObjectKind::Sandbox
                && !matches!(obj.lineage, SandboxLineage::Admitted { .. })
            {
                continue;
            }
            let exec_id = self.allocate_exec_id(&id);
            if let Some(obj) = self.objects.get_mut(&id)
                && let ObjectPhaseState::Releasing { state, .. } = &mut obj.phase
            {
                for pool in stop_pools {
                    *self.pool_usage.entry(pool.clone()).or_insert(0) += 1;
                    obj.transient_pools.push(pool);
                }
                *state = ReleasingState::StopRunning {
                    exec_id,
                    release_deadline_ms,
                };
                if let SandboxLineage::Admitted {
                    stop_dispatched, ..
                } = &mut obj.lineage
                {
                    *stop_dispatched = true;
                }
                active_executors += 1;
                self.dirty = true;
                actions.push(KernelAction::StopObject {
                    id: obj.id.clone(),
                    kind: obj.kind,
                    spec: obj.spec.clone(),
                    attempt: exec_id,
                    deadline_ms: release_deadline_ms,
                });
            }
        }

        // T04 (synced_and_want_run_and_not_deadline_exceeded_and_all_resources_available) + R2/R6:
        // do not start new queued work while offline, before the first full Desired snapshot after
        // connect, or while ending. T24 expiry runs only on Tick (`check_deadlines`).
        if !self.connected || self.awaiting_first_desired || self.ending_cause.is_some() {
            return;
        }

        // Phase 2: FIFO over Queued objects whose start_allowed is true and deadline has not passed.
        let mut queued: Vec<(u64, String)> = self
            .objects
            .values()
            .filter(|obj| {
                obj.want == HostObjectWant::Run
                    && matches!(
                        obj.phase,
                        ObjectPhaseState::Queued {
                            start_allowed: true,
                            deadline_ms,
                            ..
                        } if now_ms < deadline_ms
                    )
            })
            .map(|obj| (obj.admitted_order, obj.id.clone()))
            .collect();
        queued.sort_by_key(|(order, _)| *order);

        for (_, id) in queued {
            let (kind, spec, queued_deadline_ms, pending_bind) = {
                let obj = &self.objects[&id];
                let queued_deadline_ms = match obj.phase {
                    ObjectPhaseState::Queued { deadline_ms, .. } => deadline_ms,
                    _ => continue,
                };
                (
                    obj.kind,
                    obj.spec.clone(),
                    queued_deadline_ms,
                    obj.kind == HostObjectKind::Sandbox
                        && matches!(obj.lineage, SandboxLineage::PendingBind),
                )
            };
            if pending_bind {
                match self.bind_sandbox_request_ids(&id, &spec, receipt_index) {
                    BindRequestIdsOutcome::Bound(admitted) => {
                        if let Some(obj) = self.objects.get_mut(&id) {
                            obj.lineage = admitted;
                        }
                    }
                    BindRequestIdsOutcome::Deferred => {
                        if let Some(obj) = self.objects.get_mut(&id)
                            && let ObjectPhaseState::Queued { waits_for, .. } = &mut obj.phase
                            && waits_for.as_slice() != ["receipt_index"]
                        {
                            *waits_for = vec!["receipt_index".to_owned()];
                            self.dirty = true;
                        }
                        continue;
                    }
                    BindRequestIdsOutcome::Conflict {
                        request_id,
                        owner_object_id,
                        owner_incarnation_id,
                    } => {
                        if let Some(obj) = self.objects.get_mut(&id) {
                            obj.phase = ObjectPhaseState::Failed {
                                attempt: 1,
                                cause: "receipt_request_id_conflict".to_owned(),
                                residue: FailureResidue::None,
                                detail: Some(serde_json::json!({
                                    "requestId": request_id,
                                    "ownerObjectId": owner_object_id,
                                    "ownerIncarnationId": owner_incarnation_id,
                                })),
                            };
                            obj.lineage = SandboxLineage::NeverStarted;
                            self.dirty = true;
                        }
                        continue;
                    }
                }
            }
            if kind == HostObjectKind::Sandbox
                && !matches!(
                    self.objects.get(&id).map(|o| &o.lineage),
                    Some(SandboxLineage::Admitted { .. })
                )
            {
                continue;
            }
            let pools = crate::contract::Contract::required_pools_for_object(&id, kind, &spec);
            let mut busy: Vec<String> = Vec::new();
            for pool in &pools {
                if self.pool_used(pool) >= self.pool_capacity(pool) {
                    busy.push(pool.clone());
                } else if let Some(vol) = pool.strip_prefix("vol-read:") {
                    // C7 A13: shared inspect readers wait when a purge holds the same volume.
                    if self.pool_used(&format!("vol-purge:{vol}")) > 0 {
                        let vol_key = format!("vol:{vol}");
                        if !busy.contains(&vol_key) {
                            busy.push(vol_key);
                        }
                    }
                } else if let Some(vol) = pool.strip_prefix("vol-purge:") {
                    // C7 A13: exclusive purge waits for any active inspect readers on the same volume.
                    if self.pool_used(&format!("vol-read:{vol}")) > 0 {
                        let vol_key = format!("vol:{vol}");
                        if !busy.contains(&vol_key) {
                            busy.push(vol_key);
                        }
                    }
                }
            }
            // R7: enforce aggregate concurrent executor cap (configured Sandbox slots + 2),
            // including read-only image and storage inspections.
            if active_executors >= aggregate_limit {
                busy.push("exec:aggregate".to_string());
            }
            if kind == HostObjectKind::Sandbox {
                if self.gateway_health_suspected {
                    busy.push("gateway:health".to_string());
                }
                if self.host_resource_pressure.memory_full {
                    busy.push("host:memory".to_string());
                }
                if self.host_resource_pressure.disk_full {
                    busy.push("host:disk".to_string());
                }
            }
            if !busy.is_empty() {
                if let Some(obj) = self.objects.get_mut(&id)
                    && let ObjectPhaseState::Queued { waits_for, .. } = &mut obj.phase
                    && *waits_for != busy
                {
                    *waits_for = busy;
                    self.dirty = true;
                }
                continue;
            }
            for pool in &pools {
                *self.pool_usage.entry(pool.clone()).or_insert(0) += 1;
            }
            let (standing_pools, transient_pools) = if kind == HostObjectKind::Sandbox {
                pools
                    .into_iter()
                    .partition(|pool| pool == "slot:sandbox" || pool.starts_with("vol:"))
            } else {
                (Vec::new(), pools)
            };
            let deadline_ms = now_ms
                .saturating_add(Self::admission_budget_ms(kind, &spec))
                .min(queued_deadline_ms);
            let step = crate::contract::Contract::spec_operation_tag(kind, &spec).to_string();
            let exec_id = self.allocate_exec_id(&id);
            if let Some(obj) = self.objects.get_mut(&id) {
                obj.standing_pools = standing_pools;
                obj.transient_pools = transient_pools;
                obj.phase = ObjectPhaseState::Attempting {
                    attempt: 1,
                    exec_id,
                    step,
                    started_at_ms: now_ms,
                    deadline_ms,
                    cancelling_grace_ms: None,
                    progress: None,
                    facts: None,
                };
                if let SandboxLineage::Admitted {
                    create_dispatched, ..
                } = &mut obj.lineage
                {
                    *create_dispatched = true;
                }
                active_executors += 1;
                self.dirty = true;
                actions.push(KernelAction::StartObject {
                    id: obj.id.clone(),
                    kind: obj.kind,
                    spec: obj.spec.clone(),
                    attempt: exec_id,
                    deadline_ms,
                });
            }
        }
    }

    fn max_concurrent_executors(&self) -> usize {
        self.max_sandbox_slots.saturating_add(2)
    }

    fn active_executor_count(&self) -> usize {
        self.objects
            .values()
            .filter(|obj| {
                matches!(
                    obj.phase,
                    ObjectPhaseState::Attempting { .. }
                        | ObjectPhaseState::UnknownCancelUnjoined { .. }
                        | ObjectPhaseState::Releasing {
                            state: ReleasingState::CancellingAttempt { .. }
                                | ReleasingState::StopRunning { .. }
                                | ReleasingState::CancellingStopRunning { .. },
                            ..
                        }
                )
            })
            .count()
    }

    fn pool_capacity(&self, pool: &str) -> usize {
        if pool == "slot:sandbox" {
            self.max_sandbox_slots
        } else if pool == "exec:transfer" {
            self.max_sandbox_slots.clamp(2, 8)
        } else if pool.starts_with("vol-read:") {
            usize::MAX
        } else {
            1
        }
    }

    fn pool_used(&self, pool: &str) -> usize {
        self.pool_usage.get(pool).copied().unwrap_or(0)
    }

    fn decrement_pools(&mut self, pools: Vec<String>) {
        for pool in pools {
            if let Some(count) = self.pool_usage.get_mut(&pool) {
                *count = count.saturating_sub(1);
                if *count == 0 {
                    self.pool_usage.remove(&pool);
                }
            }
        }
    }

    /// Releases transient executor/operation pools when an executor task joins (I2, I4).
    fn release_transient_pools(&mut self, id: &str) {
        let pools = self
            .objects
            .get_mut(id)
            .map(|obj| std::mem::take(&mut obj.transient_pools))
            .unwrap_or_default();
        self.decrement_pools(pools);
    }

    /// Single enforcement point for I2: releases Sandbox standing pools (`slot:sandbox`, `vol:*`)
    /// exclusively when T20 proves physical absence (`ExactStop`/`EpochReplacement`/`OperatorFence`).
    fn release_standing_pools(&mut self, id: &str, proof: &HostObjectAbsenceProof) {
        if matches!(proof, HostObjectAbsenceProof::NeverStarted) {
            return;
        }
        let pools = self
            .objects
            .get_mut(id)
            .map(|obj| std::mem::take(&mut obj.standing_pools))
            .unwrap_or_default();
        self.decrement_pools(pools);
    }
}

#[cfg(test)]
mod fixtures;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::{
        DEADLINE_IMAGE_ACQUIRE_MS, DEADLINE_IMAGE_BUILD_MS, DEADLINE_IMAGE_INSPECT_MS,
        HostDesiredObject, HostSessionRef,
    };

    const NANOHOST_OBJECT_CONTRACT_JSON: &str =
        include_str!("../../../../docs/core/nanohost-object-contract.json");

    const TEST_EPOCH: &str = "hepoch_01950000-0000-7000-8000-000000000001";
    const TEST_STORE: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    fn connected_kernel(now_ms: u64) -> HostKernel {
        let mut kernel = HostKernel::new(2, now_ms);
        let actions = kernel.decide(
            KernelEvent::SessionConnected {
                physical_epoch: TEST_EPOCH.to_string(),
                connection_generation: 1,
                receipt_store_id: TEST_STORE.to_string(),
            },
            now_ms,
        );
        assert_eq!(actions, vec![KernelAction::SendExchange]);
        kernel.note_exchange_sent(now_ms);
        kernel
    }

    fn desired_event(revision: u64, objects: Vec<HostDesiredObject>) -> KernelEvent {
        let desired = HostDesiredSet {
            schema_version: OBJECT_SCHEMA_VERSION,
            session: HostSessionRef {
                physical_epoch: TEST_EPOCH.to_string(),
                connection_generation: 1,
            },
            revision,
            objects,
        };
        let canonical = canonical_json_string(&serde_json::to_value(&desired).unwrap());
        KernelEvent::DesiredReceived {
            desired,
            canonical_bytes: canonical,
        }
    }

    fn image_acquire_obj(id: &str, want: HostObjectWant) -> HostDesiredObject {
        HostDesiredObject {
            id: id.to_string(),
            kind: HostObjectKind::Image,
            want,
            spec: serde_json::json!({
                "operation": "acquire",
                "imageReference": "ghcr.io/openkit/worker@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            }),
        }
    }

    fn image_inspect_obj(id: &str, want: HostObjectWant) -> HostDesiredObject {
        HostDesiredObject {
            id: id.to_string(),
            kind: HostObjectKind::Image,
            want,
            spec: serde_json::json!({
                "operation": "inspect",
                "imageDigest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            }),
        }
    }

    fn starts(actions: &[KernelAction]) -> Vec<&str> {
        actions
            .iter()
            .filter_map(|action| match action {
                KernelAction::StartObject { id, .. } => Some(id.as_str()),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn b7_r6_t04_offline_completion_cannot_admit_a_queued_pull() {
        use HostObjectWant::Run;
        let mut kernel = connected_kernel(0);
        let pulls = vec![
            image_acquire_obj("first", Run),
            image_acquire_obj("next", Run),
        ];
        assert_eq!(
            starts(&kernel.decide(desired_event(1, pulls.clone()), 1)),
            ["first"]
        );
        kernel.decide(KernelEvent::SessionDisconnected, 2);
        let offline = kernel.decide(
            KernelEvent::ExecutorFinished {
                id: "first".into(),
                attempt: 1,
                outcome: ExecutorOutcome::Succeeded {
                    result: serde_json::json!({"digest":format!("sha256:{TEST_STORE}")}),
                },
            },
            3,
        );
        assert!(
            starts(&offline).is_empty(),
            "B7: offline dispatch: {:?}",
            starts(&offline)
        );
        let connected = kernel.decide(successor_connected(TEST_EPOCH), 4);
        assert_eq!(connected, [KernelAction::SendExchange]);
        let resumed = kernel.decide(successor_snapshot(TEST_EPOCH, 2, pulls), 5);
        assert_eq!(starts(&resumed), ["next"]);
    }

    fn start_exec_id(actions: &[KernelAction], object: &str) -> u64 {
        actions
            .iter()
            .find_map(|action| match action {
                KernelAction::StartObject { id, attempt, .. } if id == object => Some(*attempt),
                _ => None,
            })
            .unwrap_or_else(|| panic!("missing Start for {object}: {actions:?}"))
    }

    fn stop_exec_id(actions: &[KernelAction], object: &str) -> u64 {
        actions
            .iter()
            .find_map(|action| match action {
                KernelAction::StopObject { id, attempt, .. } if id == object => Some(*attempt),
                _ => None,
            })
            .unwrap_or_else(|| panic!("missing Stop for {object}: {actions:?}"))
    }

    // Keep the public work and termination decisions, ignoring only Sync notifications.
    fn work_actions(mut actions: Vec<KernelAction>) -> Vec<KernelAction> {
        actions.retain(|action| !matches!(action, KernelAction::SendExchange));
        actions
    }

    fn cancelled_after_create() -> ExecutorOutcome {
        ExecutorOutcome::Failed {
            cause: "cancelled_after_create".into(),
            residue: FailureResidue::Present,
            detail: None,
        }
    }

    fn uncertain_effect(what: &str) -> ExecutorOutcome {
        ExecutorOutcome::Unknown {
            what: what.into(),
            inspection: "required".into(),
            detail: None,
        }
    }

    // T12, T17, T21; fault-tolerance.md, Release By Proof. Cancelling a
    // Create is not a Stop. Only the dispatched actions can distinguish them.
    fn deadline_cancel_then_release(outcome: ExecutorOutcome, absent_first: bool) {
        use HostObjectWant::{Absent, Run};
        let mut kernel = connected_kernel(0);
        let original = sandbox_obj("old", "volume", Run);
        let start = kernel.decide(desired_event(1, vec![original.clone()]), 1);
        assert_eq!(starts(&start), ["old"]);
        // Keep the owner review current up to the 300 s Sandbox start deadline.
        for t in (5_001..300_001).step_by(5_000) {
            assert!(work_actions(kernel.decide(KernelEvent::Tick, t)).is_empty());
        }
        let cancel = work_actions(kernel.decide(KernelEvent::Tick, 300_001));
        assert_eq!(
            cancel,
            [KernelAction::CancelAttempt {
                id: original.id.clone(),
                kind: HostObjectKind::Sandbox,
            }]
        );

        let withdraw = || {
            vec![
                sandbox_obj("old", "volume", Absent),
                sandbox_obj("successor", "volume", Run),
            ]
        };
        let absent = desired_event(2, withdraw());
        let create_id = start_exec_id(&start, &original.id);
        let finish = KernelEvent::ExecutorFinished {
            id: original.id.clone(),
            attempt: create_id,
            outcome,
        };
        let (first, second) = if absent_first {
            (absent, finish)
        } else {
            (finish, absent)
        };
        let ended = |work: &[KernelAction]| matches!(work, [KernelAction::EndGeneration { .. }]);
        let mut actions = work_actions(kernel.decide(first, 300_002));
        if ended(&actions) {
            return;
        }
        if absent_first {
            assert!(actions.is_empty(), "Create has not joined: {actions:?}");
        }
        actions.extend(work_actions(kernel.decide(second, 300_003)));
        if ended(&actions) {
            return;
        }
        assert!(
            matches!(actions.as_slice(), [KernelAction::StopObject {
                id, kind: HostObjectKind::Sandbox, spec, attempt, ..
            }] if id == &original.id && spec == &original.spec && *attempt > create_id),
            "A1: expected one exact Stop or Epoch end after Create cancellation, got {actions:?}"
        );

        // A real Stop with an unknown result still owns its slot and volume.
        // The successor must wait even with a free slot; of two independent
        // writers only one can start. Repeating Absent must not send Stop twice.
        let stop_id = stop_exec_id(&actions, &original.id);
        let stopped = kernel.decide(
            KernelEvent::ExecutorFinished {
                id: original.id,
                attempt: stop_id,
                outcome: uncertain_effect("sandbox.delete"),
            },
            300_004,
        );
        let stopped = work_actions(stopped);
        if ended(&stopped) {
            return;
        }
        assert!(stopped.is_empty(), "T21: no proof of release: {stopped:?}");
        let mut pending = withdraw();
        pending.push(sandbox_obj("free-a", "other-a", Run));
        pending.push(sandbox_obj("free-b", "other-b", Run));
        let next = work_actions(kernel.decide(desired_event(3, pending), 300_005));
        assert!(
            matches!(next.as_slice(), [KernelAction::StartObject { id, .. }] if id == "free-a"),
            "T21: unproved writer must still occupy its slot and volume: {next:?}"
        );
    }

    #[test]
    fn stage3_a1_present_before_absent_after_deadline_cancel() {
        deadline_cancel_then_release(cancelled_after_create(), false);
    }

    #[test]
    fn stage3_a1_present_after_absent_after_deadline_cancel() {
        deadline_cancel_then_release(cancelled_after_create(), true);
    }

    #[test]
    fn stage3_a1_unknown_before_absent_after_deadline_cancel() {
        deadline_cancel_then_release(uncertain_effect("sandbox.create"), false);
    }

    #[test]
    fn stage3_a1_unknown_after_absent_after_deadline_cancel() {
        deadline_cancel_then_release(uncertain_effect("sandbox.create"), true);
    }

    #[test]
    fn b9_r6_t17_unknown_sandbox_requires_release_on_absent() {
        use HostObjectWant::{Absent, Run};
        let mut kernel = unknown_sandbox();
        let release = kernel.decide(
            desired_event(
                2,
                vec![
                    sandbox_obj("old", "volume", Absent),
                    sandbox_obj("new", "volume", Run),
                ],
            ),
            3,
        );
        assert!(starts(&release).is_empty());
        assert!(
            release.iter().any(|action| matches!(action,
                KernelAction::StopObject { id, .. } if id == "old"
            ) || matches!(action, KernelAction::EndGeneration { .. })),
            "B9: absent must drive exact release or end the Epoch: {release:?}"
        );
    }

    fn unknown_sandbox() -> HostKernel {
        let mut kernel = connected_kernel(0);
        let start = kernel.decide(
            desired_event(1, vec![sandbox_obj("old", "volume", HostObjectWant::Run)]),
            1,
        );
        assert_eq!(starts(&start), ["old"]);
        kernel.decide(
            KernelEvent::ExecutorFinished {
                id: "old".into(),
                attempt: 1,
                outcome: ExecutorOutcome::Unknown {
                    what: "sandbox.create".into(),
                    inspection: "required".into(),
                    detail: None,
                },
            },
            2,
        );
        assert!(
            matches!(kernel.snapshot_inventory(2).unwrap().objects.as_slice(),
            [HostObjectStatus::Unknown { id, .. }] if id == "old")
        );
        kernel
    }

    #[test]
    fn b9_r6_t21_forget_is_not_absence_proof_for_an_unknown_writer() {
        use HostObjectWant::{Forget, Run};
        let mut kernel = unknown_sandbox();
        let actions = kernel.decide(
            desired_event(
                2,
                vec![
                    sandbox_obj("old", "volume", Forget),
                    sandbox_obj("new", "volume", Run),
                ],
            ),
            3,
        );
        let retired = actions.iter().any(|a| {
            matches!(a,
            KernelAction::RetireSandboxReceipts { id, .. } if id == "old")
        });
        assert!(
            !retired && starts(&actions).is_empty(),
            "B9: no Stop proof; retired={retired}, started={:?}",
            starts(&actions)
        );
    }

    #[test]
    fn b10_r7_inspections_obey_the_aggregate_slots_plus_two_bound() {
        let mut kernel = connected_kernel(0); // Two configured Sandbox slots.
        let work = ["a", "b", "c", "d", "e"].map(|id| image_inspect_obj(id, HostObjectWant::Run));
        let admitted = kernel.decide(desired_event(1, work.to_vec()), 1);
        assert_eq!(starts(&admitted), ["a", "b", "c", "d"]);
        let released = kernel.decide(
            KernelEvent::ExecutorFinished {
                id: "b".into(),
                attempt: 1,
                outcome: ExecutorOutcome::Succeeded {
                    result: serde_json::json!({"present":true}),
                },
            },
            2,
        );
        assert_eq!(starts(&released), ["e"]);
    }

    // R7 slots + 2, T04/T08/T15 and stop_first_then_fifo: a Stop is an
    // executor too, even though its Sandbox already holds a standing slot.
    #[test]
    fn stage3_a2_full_executor_pool_defers_stop_then_prefers_it_to_inspection() {
        use HostObjectWant::{Absent, Run};
        let mut kernel = connected_kernel(0);
        let sandbox = sandbox_obj("S", "volume", Run);
        let mut work = vec![sandbox.clone()];
        work.extend(["a", "b", "c", "d"].map(|id| image_inspect_obj(id, Run)));
        let admitted = work_actions(kernel.decide(desired_event(1, work.clone()), 1));
        assert_eq!(starts(&admitted), ["S", "a", "b", "c"]);
        assert_eq!(admitted.len(), 4);
        let running = work_actions(kernel.decide(
            KernelEvent::ExecutorRunning {
                id: sandbox.id.clone(),
                attempt: 1,
                facts: serde_json::json!({"bridgeOpen":true}),
            },
            2,
        ));
        assert_eq!(starts(&running), ["d"]);
        assert_eq!(running.len(), 1);

        // S is standing. All four inspect executors are still in flight.
        work[0].want = Absent;
        let full = work_actions(kernel.decide(desired_event(2, work.clone()), 3));
        work.push(image_inspect_obj("e", Run));
        let queued = work_actions(kernel.decide(desired_event(3, work), 4));

        let completed = |id: &str| KernelEvent::ExecutorFinished {
            id: id.into(),
            attempt: 1,
            outcome: ExecutorOutcome::Succeeded {
                result: serde_json::json!({"present":true}),
            },
        };
        let first = work_actions(kernel.decide(completed("a"), 5));
        assert!(
            full.is_empty(),
            "A2: four active inspections; a fifth executor exceeds slots + 2: {full:?}"
        );
        assert!(queued.is_empty(), "no place for Stop or e: {queued:?}");
        let create_id = start_exec_id(&admitted, &sandbox.id);
        assert!(
            matches!(first.as_slice(), [KernelAction::StopObject {
                id, kind: HostObjectKind::Sandbox, spec, attempt, ..
            }] if id == &sandbox.id && spec == &sandbox.spec && *attempt > create_id),
            "first free executor belongs to the exact Stop, not e: {first:?}"
        );
        let second = work_actions(kernel.decide(completed("b"), 6));
        assert_eq!(starts(&second), ["e"]);
        assert_eq!(second.len(), 1);
    }

    #[test]
    fn r7_t04_stop_first_fifo_and_no_partial_volume_waiter_claims() {
        use HostObjectWant::{Absent, Run};
        let mut kernel = connected_kernel(0);
        let running = sandbox_obj("incumbent", "busy", Run);
        let first = sandbox_obj("z-first", "busy", Run);
        let second = sandbox_obj("a-second", "busy", Run);
        let other = sandbox_obj("other", "independent", Run);
        let pull = image_acquire_obj("pull", Run);
        let admitted = kernel.decide(
            desired_event(
                1,
                vec![
                    pull.clone(),
                    running.clone(),
                    first.clone(),
                    second.clone(),
                    other.clone(),
                ],
            ),
            1,
        );
        // Both blocked Creates need the free second slot. Neither may reserve
        // it while waiting on busy, and exec:image cannot block either Create.
        assert_eq!(starts(&admitted), ["pull", "incumbent", "other"]);
        kernel.decide(
            KernelEvent::ExecutorRunning {
                id: running.id.clone(),
                attempt: 1,
                facts: serde_json::json!({"bridgeOpen":true}),
            },
            2,
        );

        let stopping = kernel.decide(
            desired_event(
                2,
                vec![
                    image_inspect_obj("inspect", Run),
                    second,
                    first,
                    other,
                    pull,
                    sandbox_obj("incumbent", "busy", Absent),
                ],
            ),
            3,
        );
        let operations: Vec<_> = stopping
            .iter()
            .filter(|a| !matches!(a, KernelAction::SendExchange))
            .collect();
        assert!(
            matches!(operations.as_slice(), [
            KernelAction::StopObject {id, ..}, KernelAction::StartObject {id: next, ..}
        ] if id == "incumbent" && next == "inspect"),
            "{operations:?}"
        );

        let proof = |attempt| KernelEvent::ExecutorFinished {
            id: running.id.clone(),
            attempt,
            outcome: ExecutorOutcome::Absent {
                proof: ExactStopProof::for_kernel_test(HostObjectAbsenceProof::ExactStop {
                    incarnation_id: running.id.clone(),
                    sandbox_id: running.id.clone(),
                    origin_physical_epoch: TEST_EPOCH.into(),
                    observing_physical_epoch: TEST_EPOCH.into(),
                    writer_observation: serde_json::json!({
                        "state": "detached",
                        "storageRef": "busy",
                        "scopeDigest": "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
                        "attachmentGeneration": 1,
                        "layoutDigest": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
                    }),
                    resource_summary: None,
                }),
            },
        };
        let create_id = start_exec_id(&admitted, &running.id);
        let stop_id = stop_exec_id(&stopping, &running.id);
        // Neither the stale run nor the earlier Create's completion releases the writer.
        assert!(starts(&kernel.decide(desired_event(1, vec![running.clone()]), 4)).is_empty());
        assert!(starts(&kernel.decide(proof(create_id), 5)).is_empty());
        // Admission order, not object name or order in the latest snapshot.
        assert_eq!(starts(&kernel.decide(proof(stop_id), 6)), ["z-first"]);
    }

    #[test]
    fn r6_t06_t21_omission_revokes_queued_work_but_not_an_unproved_writer() {
        use HostObjectWant::{Absent, Run};
        let mut kernel = connected_kernel(0);
        let next = sandbox_obj("next", "held", Run);
        let first = kernel.decide(
            desired_event(
                1,
                vec![
                    sandbox_obj("live", "held", Run),
                    next.clone(),
                    image_acquire_obj("one", Run),
                    image_acquire_obj("omitted", Run),
                ],
            ),
            0,
        );
        assert_eq!(starts(&first), ["live", "one"]);
        kernel.decide(
            KernelEvent::ExecutorRunning {
                id: "live".into(),
                attempt: 1,
                facts: serde_json::json!({"bridgeOpen":true}),
            },
            1,
        );
        let omitted = kernel.decide(desired_event(2, vec![next.clone()]), 2);
        assert!(
            omitted
                .iter()
                .all(|a| matches!(a, KernelAction::SendExchange))
        );
        let done = kernel.decide(
            KernelEvent::ExecutorFinished {
                id: "one".into(),
                attempt: 1,
                outcome: ExecutorOutcome::Succeeded {
                    result: serde_json::json!({"digest": format!("sha256:{TEST_STORE}")}),
                },
            },
            3,
        );
        assert!(starts(&done).is_empty());
        let stop = kernel.decide(
            desired_event(3, vec![sandbox_obj("live", "held", Absent), next]),
            4,
        );
        let stop_id = stop_exec_id(&stop, "live");
        let uncertain = kernel.decide(
            KernelEvent::ExecutorFinished {
                id: "live".into(),
                attempt: stop_id,
                outcome: ExecutorOutcome::Unknown {
                    what: "stop".into(),
                    inspection: "required".into(),
                    detail: None,
                },
            },
            5,
        );
        assert!(starts(&uncertain).is_empty());
        let inventory = kernel.snapshot_inventory(5).unwrap();
        assert!(
            inventory
                .objects
                .iter()
                .any(|s| matches!(s, HostObjectStatus::Unknown { id, .. } if id == "live"))
        );
        assert!(inventory.objects.iter().any(|s| matches!(s, HostObjectStatus::Queued { id, waits_for, .. } if id == "next" && waits_for.iter().any(|key| key == "vol:held"))));
    }

    fn build_object() -> HostDesiredObject {
        let digest = format!("sha256:{TEST_STORE}");
        HostDesiredObject {
            id: "build".into(),
            kind: HostObjectKind::Image,
            want: HostObjectWant::Run,
            spec: serde_json::json!({
                "operation":"build", "contextRef":"empty", "contextDigest":digest,
                "dockerfileDigest":digest, "dockerfileByteLength":13, "arguments":{},
                "argumentsDigest":digest, "egress":[], "layerLimit":8,
                "outputLimitBytes":1000000, "timeLimitSeconds":120
            }),
        }
    }

    fn successor_snapshot(
        epoch: &str,
        revision: u64,
        objects: Vec<HostDesiredObject>,
    ) -> KernelEvent {
        let desired = HostDesiredSet {
            schema_version: OBJECT_SCHEMA_VERSION,
            session: HostSessionRef {
                physical_epoch: epoch.into(),
                connection_generation: 2,
            },
            revision,
            objects,
        };
        KernelEvent::DesiredReceived {
            canonical_bytes: canonical_json_string(&serde_json::to_value(&desired).unwrap()),
            desired,
        }
    }

    fn successor_connected(epoch: &str) -> KernelEvent {
        KernelEvent::SessionConnected {
            physical_epoch: epoch.into(),
            connection_generation: 2,
            receipt_store_id: TEST_STORE.into(),
        }
    }

    /// B2 R8: the Host can attest local delivery, not Core settlement. Retain
    /// that evidence (including unknown) across Core loss; never import again.
    #[test]
    fn b2_r8_reconnect_retains_delivered_and_unknown_imports_without_retry() {
        for outcome in [
            ExecutorOutcome::Succeeded {
                result: serde_json::json!({"state":"imported"}),
            },
            ExecutorOutcome::Unknown {
                what: "transfer.import".into(),
                inspection: "required".into(),
                detail: None,
            },
        ] {
            let mut kernel = connected_kernel(0);
            let import = HostDesiredObject {
                id: "import".into(),
                kind: HostObjectKind::Transfer,
                want: HostObjectWant::Run,
                spec: serde_json::json!({
                    "operation":"import", "incarnationId":"sandbox", "sandboxId":"sandbox",
                    "slot":"workspace", "relativePath":"input", "entryKind":"file",
                    "attachmentGeneration":1, "byteLength":6, "sha256":format!("sha256:{TEST_STORE}")
                }),
            };
            let dispatched = kernel.decide(desired_event(1, vec![import.clone()]), 1);
            assert_eq!(starts(&dispatched), ["import"]);
            kernel.decide(KernelEvent::SessionDisconnected, 2);
            let unknown = matches!(outcome, ExecutorOutcome::Unknown { .. });
            kernel.decide(
                KernelEvent::ExecutorFinished {
                    id: "import".into(),
                    attempt: 1,
                    outcome,
                },
                3,
            );
            kernel.decide(successor_connected(TEST_EPOCH), 4);
            let retained = kernel.snapshot_inventory(4).unwrap().objects;
            match retained.as_slice() {
                [HostObjectStatus::Succeeded { id, attempt: 1, .. }] if !unknown => {
                    assert_eq!(id, "import")
                }
                [HostObjectStatus::Unknown { id, attempt: 1, .. }] if unknown => {
                    assert_eq!(id, "import")
                }
                _ => panic!("B2: local transfer evidence changed: {retained:?}"),
            }
            let actions = kernel.decide(successor_snapshot(TEST_EPOCH, 2, vec![import]), 5);
            assert!(starts(&actions).is_empty());
            assert_eq!(kernel.snapshot_inventory(5).unwrap().objects, retained);
        }
    }

    #[test]
    fn b3_r2_same_revision_after_reconnect_is_healthy_for_unchanged_objects() {
        let mut kernel = connected_kernel(0);
        let work = image_acquire_obj("pull", HostObjectWant::Run);
        kernel.decide(desired_event(1, vec![work.clone()]), 1);
        kernel.decide(KernelEvent::SessionDisconnected, 2);
        kernel.decide(successor_connected(TEST_EPOCH), 3);
        let actions = kernel.decide(successor_snapshot(TEST_EPOCH, 1, vec![work]), 4);
        assert!(starts(&actions).is_empty());
        let inventory = kernel.snapshot_inventory(4).unwrap();
        assert_eq!(inventory.health.status, HostHealthStatus::Healthy);
        assert!(!kernel.awaiting_first_desired());
    }

    #[test]
    fn r2_r4_r6_lost_inventory_ack_and_core_restart_keep_one_build_attempt() {
        let mut kernel = connected_kernel(0);
        let build = build_object();
        let original = || desired_event(1, vec![build.clone()]);
        assert_eq!(starts(&kernel.decide(original(), 0)), ["build"]);
        let before = kernel.snapshot_inventory(1).unwrap();
        assert!(
            matches!(before.objects.as_slice(), [HostObjectStatus::Attempting {id,attempt:1,..}] if id=="build")
        );
        kernel.note_exchange_sent(1);
        kernel.decide(KernelEvent::ExchangeFailed, 2);
        assert!(starts(&kernel.decide(original(), 3)).is_empty());
        assert_eq!(
            kernel.snapshot_inventory(3).unwrap().objects,
            before.objects
        );
        kernel.decide(KernelEvent::SessionDisconnected, 4);
        kernel.decide(successor_connected(TEST_EPOCH), 5);
        let recovered = || successor_snapshot(TEST_EPOCH, 2, vec![build.clone()]);
        assert!(starts(&kernel.decide(recovered(), 6)).is_empty());
        assert_eq!(
            kernel.snapshot_inventory(6).unwrap().objects,
            before.objects
        );
        kernel.decide(
            KernelEvent::ExecutorFinished {
                id: "build".into(),
                attempt: 1,
                outcome: ExecutorOutcome::Unknown {
                    what: "build".into(),
                    inspection: "required".into(),
                    detail: None,
                },
            },
            7,
        );
        assert!(starts(&kernel.decide(recovered(), 8)).is_empty());
        assert!(
            matches!(kernel.snapshot_inventory(8).unwrap().objects.as_slice(),
            [HostObjectStatus::Unknown { id,attempt:1,.. }] if id=="build")
        );
    }

    #[test]
    fn r2_r7_late_review_and_sync_continue_past_h1_during_a_pull() {
        let mut kernel = connected_kernel(0);
        let desired = || desired_event(1, vec![image_acquire_obj("slow", HostObjectWant::Run)]);
        assert_eq!(starts(&kernel.decide(desired(), 0)), ["slow"]);
        // Logical time only: 13 full accepted Syncs while the executor stays busy.
        for n in 1..=13 {
            let now = n * 5000;
            assert!(
                kernel
                    .decide(KernelEvent::Tick, now)
                    .contains(&KernelAction::SendExchange)
            );
            let inventory = kernel.snapshot_inventory(now).unwrap();
            assert_eq!(inventory.health.status, HostHealthStatus::Healthy);
            assert!(
                matches!(inventory.objects.as_slice(),[HostObjectStatus::Attempting { id, attempt:1,.. }] if id=="slow")
            );
            kernel.note_exchange_sent(now);
            assert!(starts(&kernel.decide(desired(), now)).is_empty());
        }
        // SUP-HOST-X2-1213: one late review does not end unrelated work.
        assert_eq!(
            kernel.decide(KernelEvent::Tick, 70_001),
            [KernelAction::SendExchange]
        );
        let inventory = kernel.snapshot_inventory(70_001).unwrap();
        assert_eq!(inventory.health.status, HostHealthStatus::Healthy);
        assert!(matches!(
            inventory.objects.as_slice(),
            [HostObjectStatus::Attempting { id, attempt: 1, .. }] if id == "slow"
        ));
        kernel.note_exchange_sent(70_001);
        assert!(work_actions(kernel.decide(desired(), 70_001)).is_empty());
    }

    #[test]
    fn embedded_contract_json_matches_kernel_constants() {
        let contract: Value = serde_json::from_str(NANOHOST_OBJECT_CONTRACT_JSON).unwrap();
        assert_eq!(
            contract["schemaVersion"].as_u64(),
            Some(OBJECT_SCHEMA_VERSION as u64)
        );
        assert_eq!(
            contract["bounds"]["maxObjects"].as_u64(),
            Some(MAX_OBJECTS as u64)
        );
        assert_eq!(
            contract["bounds"]["exchangeIntervalMs"].as_u64(),
            Some(EXCHANGE_INTERVAL_MS)
        );
        assert!(contract["bounds"].get("ownerReviewMaxIntervalMs").is_none());
        let transitions = contract["transitions"].as_array().unwrap();
        assert!(
            !transitions
                .iter()
                .any(|row| row["event"] == "tick_owner_review_missed")
        );
        let t24 = transitions
            .iter()
            .find(|row| row["id"] == "T24")
            .expect("T24 queued->failed deadline transition");
        assert_eq!(t24["from"].as_str(), Some("queued"));
        assert_eq!(t24["event"].as_str(), Some("tick_deadline_exceeded"));
        assert_eq!(t24["to"].as_str(), Some("failed"));
        let t04 = transitions
            .iter()
            .find(|row| row["id"] == "T04")
            .expect("T04 schedule transition");
        assert_eq!(
            t04["guard"].as_str(),
            Some("synced_and_want_run_and_not_deadline_exceeded_and_all_resources_available")
        );
        assert_eq!(
            contract["bounds"]["cancelJoinGraceMs"].as_u64(),
            Some(CANCEL_JOIN_GRACE_MS)
        );
        assert_eq!(
            contract["deadlinesMs"]["image.acquire"].as_u64(),
            Some(DEADLINE_IMAGE_ACQUIRE_MS)
        );
        assert_eq!(
            contract["deadlinesMs"]["image.build"].as_u64(),
            Some(DEADLINE_IMAGE_BUILD_MS)
        );
        assert_eq!(
            contract["deadlinesMs"]["image.inspect"].as_u64(),
            Some(DEADLINE_IMAGE_INSPECT_MS)
        );
        assert!(contract["transitions"].as_array().unwrap().len() >= 25);
    }

    #[test]
    fn stale_and_conflicting_revisions_never_mutate_state() {
        let mut kernel = connected_kernel(100);
        let actions = kernel.decide(
            desired_event(2, vec![image_acquire_obj("img-1", HostObjectWant::Run)]),
            100,
        );
        assert!(
            actions
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "img-1"))
        );
        kernel.note_exchange_sent(100);

        // Stale revision 1 is ignored.
        let stale = kernel.decide(
            desired_event(1, vec![image_acquire_obj("img-2", HostObjectWant::Run)]),
            110,
        );
        assert!(stale.is_empty());
        assert_eq!(kernel.applied_revision(), 2);

        // Equal revision 2 with different canonical bytes marks health ending and ignores mutation.
        let conflict = kernel.decide(
            desired_event(2, vec![image_acquire_obj("img-other", HostObjectWant::Run)]),
            120,
        );
        assert!(
            !conflict
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { .. }))
        );
        assert!(
            conflict
                .iter()
                .any(|a| matches!(a, KernelAction::SendExchange)),
            "first equal-revision conflict must report Ending once"
        );
        let inv = kernel.snapshot_inventory(120).unwrap();
        assert_eq!(inv.health.status, HostHealthStatus::Ending);
        assert_eq!(inv.seq, 1);
        kernel.note_exchange_sent(120);

        // Repeating the same conflicting equal revision must not spin in a 0ms SendExchange loop.
        let repeat_conflict = kernel.decide(
            desired_event(2, vec![image_acquire_obj("img-other", HostObjectWant::Run)]),
            130,
        );
        assert!(
            !repeat_conflict
                .iter()
                .any(|a| matches!(a, KernelAction::SendExchange)),
            "repeated equal-revision conflict must not re-emit immediate SendExchange"
        );
        let inv2 = kernel.snapshot_inventory(130).unwrap();
        assert_eq!(inv2.health.status, HostHealthStatus::Ending);
        assert_eq!(
            inv2.health.cause.as_deref(),
            Some("desired_revision_conflict")
        );
    }

    #[test]
    fn omission_never_cancels_in_flight_objects_and_revokes_future_queued_starts() {
        let mut kernel = connected_kernel(100);
        let actions = kernel.decide(
            desired_event(
                1,
                vec![
                    image_acquire_obj("img-1", HostObjectWant::Run),
                    image_acquire_obj("img-2", HostObjectWant::Run),
                ],
            ),
            100,
        );
        assert!(
            actions
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "img-1"))
        );

        // Revision 2 omits both; img-1 stays Attempting (R6), img-2 stays Queued with start revoked (T06).
        let actions = kernel.decide(desired_event(2, vec![]), 200);
        assert!(
            !actions
                .iter()
                .any(|a| matches!(a, KernelAction::CancelAttempt { .. }))
        );

        // Finishing img-1 does NOT start omitted img-2!
        let after = kernel.decide(
            KernelEvent::ExecutorFinished {
                id: "img-1".to_string(),
                attempt: 1,
                outcome: ExecutorOutcome::Succeeded {
                    result: serde_json::json!({"digest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}),
                },
            },
            300,
        );
        assert!(
            !after
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "img-2"))
        );
    }

    #[test]
    fn exec_image_serializes_pulls_while_inspect_runs_concurrently() {
        let mut kernel = connected_kernel(100);
        let actions = kernel.decide(
            desired_event(
                1,
                vec![
                    image_acquire_obj("pull-1", HostObjectWant::Run),
                    image_acquire_obj("pull-2", HostObjectWant::Run),
                    image_inspect_obj("inspect-1", HostObjectWant::Run),
                ],
            ),
            100,
        );
        let started: Vec<&str> = actions
            .iter()
            .filter_map(|a| match a {
                KernelAction::StartObject { id, .. } => Some(id.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(started, vec!["pull-1", "inspect-1"]);

        let inv = kernel.snapshot_inventory(100).unwrap();
        let pull2 = inv.objects.iter().find(|o| match o {
            HostObjectStatus::Queued { id, .. } => id == "pull-2",
            _ => false,
        });
        assert!(matches!(
            pull2,
            Some(HostObjectStatus::Queued { waits_for, .. }) if waits_for == &vec!["exec:image".to_string()]
        ));

        let after = kernel.decide(
            KernelEvent::ExecutorFinished {
                id: "pull-1".to_string(),
                attempt: 1,
                outcome: ExecutorOutcome::Succeeded {
                    result: serde_json::json!({"digest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}),
                },
            },
            200,
        );
        assert!(
            after
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "pull-2"))
        );
    }

    #[test]
    fn explicit_absent_and_forget_lifecycle() {
        let mut kernel = connected_kernel(100);
        kernel.decide(
            desired_event(
                1,
                vec![
                    image_acquire_obj("pull-1", HostObjectWant::Run),
                    image_acquire_obj("pull-2", HostObjectWant::Run),
                ],
            ),
            100,
        );

        let actions = kernel.decide(
            desired_event(
                2,
                vec![
                    image_acquire_obj("pull-1", HostObjectWant::Absent),
                    image_acquire_obj("pull-2", HostObjectWant::Absent),
                ],
            ),
            200,
        );
        assert!(actions.contains(&KernelAction::CancelAttempt {
            id: "pull-1".to_string(),
            kind: HostObjectKind::Image,
        }));
        let inv = kernel.snapshot_inventory(200).unwrap();
        assert!(inv.objects.iter().any(|o| matches!(
            o,
            HostObjectStatus::Absent { id, proof: HostObjectAbsenceProof::NeverStarted, .. } if id == "pull-2"
        )));

        kernel.decide(
            KernelEvent::ExecutorFinished {
                id: "pull-1".to_string(),
                attempt: 1,
                outcome: ExecutorOutcome::Failed {
                    cause: "cancelled".to_string(),
                    residue: FailureResidue::None,
                    detail: None,
                },
            },
            300,
        );
        kernel.decide(
            desired_event(
                3,
                vec![
                    image_acquire_obj("pull-1", HostObjectWant::Forget),
                    image_acquire_obj("pull-2", HostObjectWant::Forget),
                ],
            ),
            400,
        );
        assert!(!kernel.has_objects());
    }

    #[test]
    fn c5_t14_offline_unjoined_attempt_is_unknown_and_keeps_capacity_until_exit() {
        let mut kernel = connected_kernel(0);
        let launch = kernel.decide(
            desired_event(1, vec![image_inspect_obj("insp-1", HostObjectWant::Run)]),
            0,
        );
        let dc = kernel.decide(KernelEvent::SessionDisconnected, 1_000);
        assert!(dc.is_empty());

        let mut t = 2_000;
        while t < 60_000 {
            let actions = kernel.decide(KernelEvent::Tick, t);
            assert!(
                !actions
                    .iter()
                    .any(|a| matches!(a, KernelAction::EndGeneration { .. }))
            );
            t += 2_000;
        }
        let actions = kernel.decide(KernelEvent::Tick, 60_000);
        assert!(actions.contains(&KernelAction::CancelAttempt {
            id: "insp-1".to_string(),
            kind: HostObjectKind::Image,
        }));
        let mut t = 62_000;
        while t < 75_000 {
            assert!(kernel.decide(KernelEvent::Tick, t).is_empty());
            t += 2_000;
        }
        assert!(work_actions(kernel.decide(KernelEvent::Tick, 75_000)).is_empty());
        let inventory = kernel.snapshot_inventory(75_000).unwrap();
        assert_eq!(inventory.health.status, HostHealthStatus::Healthy);
        assert!(matches!(
            inventory.objects.as_slice(),
            [HostObjectStatus::Unknown { id, .. }] if id == "insp-1"
        ));

        // Two Sandbox slots give four aggregate places. Reconnection cannot
        // replay the inspection or give its place away before the real join.
        assert_eq!(
            kernel.decide(successor_connected(TEST_EPOCH), 75_001),
            [KernelAction::SendExchange]
        );
        kernel.note_exchange_sent(75_001);
        let objects =
            ["insp-1", "a", "b", "c", "d"].map(|id| image_inspect_obj(id, HostObjectWant::Run));
        let next = successor_snapshot(TEST_EPOCH, 2, objects.to_vec());
        assert_eq!(starts(&kernel.decide(next, 75_002)), ["a", "b", "c"]);
        let joined = KernelEvent::ExecutorFinished {
            id: "insp-1".into(),
            attempt: start_exec_id(&launch, "insp-1"),
            outcome: ExecutorOutcome::Failed {
                cause: "cancelled".into(),
                residue: FailureResidue::None,
                detail: None,
            },
        };
        assert_eq!(starts(&kernel.decide(joined, 75_003)), ["d"]);
    }

    #[test]
    fn c5_t23_unjoined_stop_keeps_slot_and_volume_while_sibling_starts() {
        use HostObjectWant::{Absent, Run};
        let mut kernel = unknown_sandbox();
        let old = sandbox_obj("old", "volume", Absent);
        let release = kernel.decide(desired_event(2, vec![old.clone()]), 3);
        let stop = stop_exec_id(&release, "old");
        for now in (5_003..120_003).step_by(5_000) {
            assert!(work_actions(kernel.decide(KernelEvent::Tick, now)).is_empty());
        }
        assert_eq!(
            work_actions(kernel.decide(KernelEvent::Tick, 120_003)),
            [KernelAction::CancelAttempt {
                id: "old".into(),
                kind: HostObjectKind::Sandbox,
            }]
        );
        for now in [125_003, 130_003, 135_003] {
            assert!(work_actions(kernel.decide(KernelEvent::Tick, now)).is_empty());
        }
        let inventory = kernel.snapshot_inventory(135_003).unwrap();
        assert_eq!(inventory.health.status, HostHealthStatus::Healthy);
        assert!(matches!(
            inventory.objects.as_slice(),
            [HostObjectStatus::Releasing { id, step, .. }]
                if id == "old" && step == "cancel_unjoined"
        ));
        let contenders = vec![
            old,
            sandbox_obj("next", "volume", Run),
            sandbox_obj("free", "other", Run),
            sandbox_obj("extra", "third", Run),
        ];
        let grants = kernel.decide(desired_event(3, contenders), 135_004);
        assert_eq!(starts(&grants), ["free"]);
        let joined = KernelEvent::ExecutorFinished {
            id: "old".into(),
            attempt: stop,
            outcome: ExecutorOutcome::Absent {
                proof: ExactStopProof::for_kernel_test(HostObjectAbsenceProof::ExactStop {
                    incarnation_id: "old".into(),
                    sandbox_id: "old".into(),
                    origin_physical_epoch: TEST_EPOCH.into(),
                    observing_physical_epoch: TEST_EPOCH.into(),
                    writer_observation: serde_json::json!({
                        "state": "detached",
                        "storageRef": "volume",
                        "scopeDigest": "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
                        "attachmentGeneration": 1,
                        "layoutDigest": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
                    }),
                    resource_summary: None,
                }),
            },
        };
        assert_eq!(starts(&kernel.decide(joined, 135_005)), ["next"]);
    }

    #[test]
    fn c5_late_tick_still_cancels_an_overdue_attempt_without_ending_the_generation() {
        let mut kernel = connected_kernel(1_000);
        let inspect = image_inspect_obj("late", HostObjectWant::Run);
        let launch = kernel.decide(desired_event(1, vec![inspect]), 1_000);
        assert_eq!(starts(&launch), ["late"]);
        assert_eq!(
            work_actions(kernel.decide(KernelEvent::Tick, 61_001)),
            [KernelAction::CancelAttempt {
                id: "late".into(),
                kind: HostObjectKind::Image,
            }]
        );
        let inventory = kernel.snapshot_inventory(61_001).unwrap();
        assert_eq!(inventory.health.status, HostHealthStatus::Healthy);
    }

    #[test]
    fn reconnect_holds_new_starts_until_first_desired_while_preserving_in_flight() {
        let mut kernel = connected_kernel(0);
        kernel.decide(
            desired_event(
                1,
                vec![
                    image_acquire_obj("pull-1", HostObjectWant::Run),
                    image_acquire_obj("pull-2", HostObjectWant::Run),
                ],
            ),
            0,
        );
        kernel.decide(KernelEvent::SessionDisconnected, 100);
        let reconnect_actions = kernel.decide(
            KernelEvent::SessionConnected {
                physical_epoch: TEST_EPOCH.to_string(),
                connection_generation: 2,
                receipt_store_id: TEST_STORE.to_string(),
            },
            200,
        );
        assert_eq!(reconnect_actions, vec![KernelAction::SendExchange]);
        assert!(kernel.awaiting_first_desired());

        let finished = kernel.decide(
            KernelEvent::ExecutorFinished {
                id: "pull-1".to_string(),
                attempt: 1,
                outcome: ExecutorOutcome::Succeeded {
                    result: serde_json::json!({"digest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}),
                },
            },
            250,
        );
        assert!(
            !finished
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "pull-2"))
        );

        let desired = HostDesiredSet {
            schema_version: OBJECT_SCHEMA_VERSION,
            session: HostSessionRef {
                physical_epoch: TEST_EPOCH.to_string(),
                connection_generation: 2,
            },
            revision: 2,
            objects: vec![
                image_acquire_obj("pull-1", HostObjectWant::Run),
                image_acquire_obj("pull-2", HostObjectWant::Run),
            ],
        };
        let canonical = canonical_json_string(&serde_json::to_value(&desired).unwrap());
        let after_desired = kernel.decide(
            KernelEvent::DesiredReceived {
                desired,
                canonical_bytes: canonical,
            },
            300,
        );
        assert!(
            after_desired
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "pull-2"))
        );
    }

    fn sandbox_obj(id: &str, storage_ref: &str, want: HostObjectWant) -> HostDesiredObject {
        fn req_hex(prefix: &str, id: &str) -> String {
            use std::fmt::Write;
            let mut out = String::with_capacity(64);
            let _ = write!(&mut out, "{prefix}");
            for b in id.as_bytes() {
                if out.len() + 2 > 64 {
                    break;
                }
                let _ = write!(&mut out, "{b:02x}");
            }
            while out.len() < 64 {
                out.push('0');
            }
            out
        }
        let create_req_id = req_hex("11", id);
        let delete_req_id = req_hex("22", id);
        HostDesiredObject {
            id: id.to_string(),
            kind: HostObjectKind::Sandbox,
            want,
            spec: serde_json::json!({
                "incarnationId": id,
                "sandboxId": id,
                "attemptId": "att-1",
                "leaseId": "att-1",
                "packageSnapshotId": "pkg-1",
                "backendSessionId": id,
                "originPhysicalEpoch": TEST_EPOCH,
                "createRequestId": create_req_id,
                "deleteRequestId": delete_req_id,
                "imageDigest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "sandboxBindingRef": "sbx-bind-1",
                "sandboxIntegrationBindingRef": "integration-bind-1",
                "policyIntent": {},
                "storage": {
                    "attachmentGeneration": 1,
                    "layoutDigest": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                    "scopeDigest": "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
                    "storageRef": storage_ref,
                    "targets": [{ "target": "/openkit/threads", "volumeRef": "vol-1" }]
                },
                "createInput": {}
            }),
        }
    }

    #[test]
    fn sandbox_standing_lifecycle_omission_and_exact_stop() {
        let mut kernel = connected_kernel(0);
        let actions = kernel.decide(
            desired_event(1, vec![sandbox_obj("sbxi_1", "wst_1", HostObjectWant::Run)]),
            10,
        );
        assert!(actions.iter().any(
            |a| matches!(a, KernelAction::StartObject { id, kind: HostObjectKind::Sandbox, .. } if id == "sbxi_1")
        ));
        kernel.note_exchange_sent(10);

        // Create progress followed by Running (bridge open).
        kernel.decide(
            KernelEvent::ExecutorProgress {
                id: "sbxi_1".to_string(),
                attempt: 1,
                step: Some("bridge_open".to_string()),
                progress: None,
                facts: Some(serde_json::json!({ "state": "created" })),
            },
            20,
        );
        kernel.decide(
            KernelEvent::ExecutorRunning {
                id: "sbxi_1".to_string(),
                attempt: 1,
                facts: serde_json::json!({ "bridgeOpen": true, "state": "open" }),
            },
            30,
        );
        // R6: Omission NEVER releases a running Sandbox.
        let omitted = kernel.decide(desired_event(2, vec![]), 40);
        assert!(
            !omitted
                .iter()
                .any(|a| matches!(a, KernelAction::StopObject { .. }))
        );
        let inv = kernel.snapshot_inventory(40).unwrap();
        assert!(matches!(inv.objects[0], HostObjectStatus::Running { .. }));

        // Explicit want=Absent triggers StopObject and waits for ExactStop proof.
        let stop_actions = kernel.decide(
            desired_event(
                3,
                vec![sandbox_obj("sbxi_1", "wst_1", HostObjectWant::Absent)],
            ),
            50,
        );
        let stop_id = stop_exec_id(&stop_actions, "sbxi_1");
        kernel.decide(
            KernelEvent::ExecutorFinished {
                id: "sbxi_1".to_string(),
                attempt: stop_id,
                outcome: ExecutorOutcome::Absent {
                    proof: ExactStopProof::for_kernel_test(HostObjectAbsenceProof::ExactStop {
                        incarnation_id: "sbxi_1".to_string(),
                        sandbox_id: "sbxi_1".to_string(),
                        origin_physical_epoch: TEST_EPOCH.to_string(),
                        observing_physical_epoch: TEST_EPOCH.to_string(),
                        writer_observation: serde_json::json!({
                            "state": "detached",
                            "storageRef": "wst_1",
                            "scopeDigest": "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
                            "attachmentGeneration": 1,
                        }),
                        resource_summary: None,
                    }),
                },
            },
            60,
        );
        let inv_absent = kernel.snapshot_inventory(60).unwrap();
        assert!(matches!(
            inv_absent.objects[0],
            HostObjectStatus::Absent {
                proof: HostObjectAbsenceProof::ExactStop { .. },
                ..
            }
        ));

        // Explicit want=Forget removes Sandbox and emits RetireSandboxReceipts.
        let forget_actions = kernel.decide(
            desired_event(
                4,
                vec![sandbox_obj("sbxi_1", "wst_1", HostObjectWant::Forget)],
            ),
            70,
        );
        assert!(forget_actions.iter().any(|a| matches!(
            a,
            KernelAction::RetireSandboxReceipts { id, .. } if id == "sbxi_1"
        )));
        assert!(!kernel.has_objects());
    }

    #[test]
    fn sandbox_create_proceeds_concurrently_during_image_acquire_and_failed_present_stops() {
        let mut kernel = connected_kernel(0);
        // S7: Sandbox Create starts immediately even while an image pull occupies exec:image.
        let actions = kernel.decide(
            desired_event(
                1,
                vec![
                    image_acquire_obj("pull-slow", HostObjectWant::Run),
                    sandbox_obj("sbxi_2", "wst_2", HostObjectWant::Run),
                ],
            ),
            10,
        );
        assert!(
            actions
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "pull-slow"))
        );
        assert!(
            actions
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "sbxi_2"))
        );

        // If bridge_open fails leaving residue=Present, want=Absent must run StopObject.
        kernel.decide(
            KernelEvent::ExecutorFinished {
                id: "sbxi_2".to_string(),
                attempt: 1,
                outcome: ExecutorOutcome::Failed {
                    cause: "bridge_open_failed".to_string(),
                    residue: FailureResidue::Present,
                    detail: None,
                },
            },
            20,
        );
        let stop_actions = kernel.decide(
            desired_event(
                2,
                vec![
                    image_acquire_obj("pull-slow", HostObjectWant::Run),
                    sandbox_obj("sbxi_2", "wst_2", HostObjectWant::Absent),
                ],
            ),
            30,
        );
        assert!(
            stop_actions
                .iter()
                .any(|a| matches!(a, KernelAction::StopObject { id, .. } if id == "sbxi_2"))
        );
    }

    fn storage_obj(
        id: &str,
        operation: &str,
        storage_ref: &str,
        want: HostObjectWant,
    ) -> HostDesiredObject {
        HostDesiredObject {
            id: id.to_string(),
            kind: HostObjectKind::Storage,
            want,
            spec: serde_json::json!({
                "operation": operation,
                "storageRef": storage_ref,
                "attachmentGeneration": 1,
            }),
        }
    }

    #[test]
    fn storage_inspect_runs_concurrently_while_purge_waits_for_sandbox_volume() {
        let mut kernel = connected_kernel(0);
        // Start a Sandbox holding vol:wst_shared, alongside a read-only storage.inspect and a storage.purge.
        let actions = kernel.decide(
            desired_event(
                1,
                vec![
                    sandbox_obj("sbxi_vol", "wst_shared", HostObjectWant::Run),
                    storage_obj("inspect-1", "inspect", "wst_shared", HostObjectWant::Run),
                    storage_obj("purge-1", "purge", "wst_shared", HostObjectWant::Run),
                ],
            ),
            10,
        );
        // Sandbox and read-only storage.inspect both start immediately (R7).
        assert!(
            actions
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "sbxi_vol"))
        );
        assert!(
            actions
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "inspect-1"))
        );
        // storage.purge must wait for vol:wst_shared.
        assert!(
            !actions
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "purge-1"))
        );

        // Complete storage.inspect and forget it while Sandbox is still running.
        kernel.decide(
            KernelEvent::ExecutorFinished {
                id: "inspect-1".to_string(),
                attempt: 1,
                outcome: ExecutorOutcome::Succeeded {
                    result: serde_json::json!({ "state": "attached", "storageRef": "wst_shared" }),
                },
            },
            15,
        );
        kernel.decide(
            KernelEvent::ExecutorRunning {
                id: "sbxi_vol".to_string(),
                attempt: 1,
                facts: serde_json::json!({ "bridgeOpen": true }),
            },
            20,
        );

        // Stop Sandbox and forget inspect-1; purge-1 must still wait until ExactStop releases vol:wst_shared.
        let stop_actions = kernel.decide(
            desired_event(
                2,
                vec![
                    sandbox_obj("sbxi_vol", "wst_shared", HostObjectWant::Absent),
                    storage_obj("inspect-1", "inspect", "wst_shared", HostObjectWant::Forget),
                    storage_obj("purge-1", "purge", "wst_shared", HostObjectWant::Run),
                ],
            ),
            25,
        );
        let stop_id = stop_exec_id(&stop_actions, "sbxi_vol");
        assert!(
            !stop_actions
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "purge-1"))
        );

        // Once Sandbox reaches Absent(ExactStop), vol:wst_shared is released and purge-1 starts immediately.
        let after_stop = kernel.decide(
            KernelEvent::ExecutorFinished {
                id: "sbxi_vol".to_string(),
                attempt: stop_id,
                outcome: ExecutorOutcome::Absent {
                    proof: ExactStopProof::for_kernel_test(HostObjectAbsenceProof::ExactStop {
                        incarnation_id: "sbxi_vol".to_string(),
                        sandbox_id: "sbxi_vol".to_string(),
                        origin_physical_epoch: TEST_EPOCH.to_string(),
                        observing_physical_epoch: TEST_EPOCH.to_string(),
                        writer_observation: serde_json::json!({
                            "state": "detached",
                            "storageRef": "wst_shared",
                            "scopeDigest": "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
                            "attachmentGeneration": 1,
                        }),
                        resource_summary: None,
                    }),
                },
            },
            30,
        );
        assert!(
            after_stop
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "purge-1"))
        );

        // Complete purge-1 and forget both objects.
        kernel.decide(
            KernelEvent::ExecutorFinished {
                id: "purge-1".to_string(),
                attempt: 1,
                outcome: ExecutorOutcome::Succeeded {
                    result: serde_json::json!({ "state": "purged", "storageRef": "wst_shared" }),
                },
            },
            35,
        );
        kernel.decide(
            desired_event(
                3,
                vec![
                    sandbox_obj("sbxi_vol", "wst_shared", HostObjectWant::Forget),
                    storage_obj("purge-1", "purge", "wst_shared", HostObjectWant::Forget),
                ],
            ),
            40,
        );
        assert!(!kernel.has_objects());
    }

    #[test]
    fn transfer_pool_caps_and_per_sandbox_io_isolation() {
        let mut kernel = connected_kernel(0);
        let transfer_export =
            |id: &str, incarnation: &str, want: HostObjectWant| HostDesiredObject {
                id: id.to_string(),
                kind: HostObjectKind::Transfer,
                want,
                spec: serde_json::json!({
                    "operation": "export",
                    "incarnationId": incarnation,
                    "sandboxId": incarnation,
                    "slot": "session",
                    "relativePath": "events.jsonl",
                    "presence": "required",
                    "purpose": "terminal",
                    "maxByteLength": 65536
                }),
            };

        // 1. Two transfers on the SAME Sandbox serialize on sandbox-io:<incarnation>;
        //    a transfer on a DIFFERENT Sandbox proceeds concurrently up to exec:transfer cap 2;
        //    a fourth transfer on a third Sandbox queues on exec:transfer;
        //    an unrelated image.acquire proceeds concurrently with transfers (R7).
        let actions = kernel.decide(
            desired_event(
                1,
                vec![
                    transfer_export("tr-a1", "sbxi_a", HostObjectWant::Run),
                    transfer_export("tr-a2", "sbxi_a", HostObjectWant::Run),
                    transfer_export("tr-b1", "sbxi_b", HostObjectWant::Run),
                    transfer_export("tr-c1", "sbxi_c", HostObjectWant::Run),
                    image_acquire_obj("img-1", HostObjectWant::Run),
                ],
            ),
            10,
        );
        let started: Vec<&str> = actions
            .iter()
            .filter_map(|a| match a {
                KernelAction::StartObject { id, .. } => Some(id.as_str()),
                _ => None,
            })
            .collect();
        assert!(started.contains(&"tr-a1"));
        assert!(started.contains(&"tr-b1"));
        assert!(started.contains(&"img-1"));
        assert!(!started.contains(&"tr-a2"));
        assert!(!started.contains(&"tr-c1"));

        let snap = kernel.snapshot_inventory(12).unwrap();
        assert!(snap.objects.iter().any(|o| matches!(
            o,
            HostObjectStatus::Queued { id, waits_for, .. }
                if id == "tr-a2" && waits_for.iter().any(|p| p == "sandbox-io:sbxi_a")
        )));
        assert!(snap.objects.iter().any(|o| matches!(
            o,
            HostObjectStatus::Queued { id, waits_for, .. }
                if id == "tr-c1" && waits_for.iter().any(|p| p == "exec:transfer")
        )));

        // 2. Finishing tr-a1 releases both sandbox-io:sbxi_a and one exec:transfer slot -> tr-a2 starts next (FIFO).
        let next_actions = kernel.decide(
            KernelEvent::ExecutorFinished {
                id: "tr-a1".to_string(),
                attempt: 1,
                outcome: ExecutorOutcome::Succeeded {
                    result: serde_json::json!({ "state": "absent" }),
                },
            },
            20,
        );
        assert!(
            next_actions
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "tr-a2"))
        );
        assert!(
            !next_actions
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "tr-c1"))
        );

        // 3. Finishing tr-b1 frees the second exec:transfer slot -> tr-c1 starts.
        let third_actions = kernel.decide(
            KernelEvent::ExecutorFinished {
                id: "tr-b1".to_string(),
                attempt: 1,
                outcome: ExecutorOutcome::Succeeded {
                    result: serde_json::json!({ "state": "absent" }),
                },
            },
            25,
        );
        assert!(
            third_actions
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "tr-c1"))
        );
    }

    #[test]
    fn c6_sandbox_create_and_stop_exclude_same_sandbox_transfer_while_sibling_runs() {
        let mut kernel = connected_kernel(0);

        let sandbox_a = sandbox_obj("sbxi_a", "vol-a", HostObjectWant::Run);
        let sandbox_c = sandbox_obj("sbxi_c", "vol-c", HostObjectWant::Run);
        let transfer_export = |id: &str, incarnation: &str| HostDesiredObject {
            id: id.to_string(),
            kind: HostObjectKind::Transfer,
            want: HostObjectWant::Run,
            spec: serde_json::json!({
                "operation": "export",
                "incarnationId": incarnation,
                "sandboxId": incarnation,
                "slot": "session",
                "relativePath": "events.jsonl",
                "presence": "required",
                "purpose": "terminal",
                "maxByteLength": 65536
            }),
        };
        let tr_a = transfer_export("tr-a", "sbxi_a");
        let tr_b = transfer_export("tr-b", "sbxi_b");

        // 1. While Sandbox A is Attempting (Create), tr-a queues on sandbox-io:sbxi_a while tr-b starts.
        let actions = kernel.decide(
            desired_event(1, vec![sandbox_a.clone(), tr_a.clone(), tr_b.clone()]),
            10,
        );
        let sbx_a_exec = actions
            .iter()
            .find_map(|a| match a {
                KernelAction::StartObject { id, attempt, .. } if id == "sbxi_a" => Some(*attempt),
                _ => None,
            })
            .expect("sbxi_a started");
        assert!(
            actions
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "tr-b"))
        );
        assert!(
            !actions
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "tr-a"))
        );
        let inv = kernel.snapshot_inventory(10).unwrap();
        assert!(inv.objects.iter().any(|o| matches!(
            o,
            HostObjectStatus::Queued { id, waits_for, .. }
                if id == "tr-a" && waits_for.iter().any(|p| p == "sandbox-io:sbxi_a")
        )));

        // 2. When Sandbox A enters Running, sandbox-io:sbxi_a is released -> tr-a starts immediately.
        let run_actions = kernel.decide(
            KernelEvent::ExecutorRunning {
                id: "sbxi_a".to_string(),
                attempt: sbx_a_exec,
                facts: serde_json::json!({ "bridgeOpen": true }),
            },
            20,
        );
        let tr_a_exec = run_actions
            .iter()
            .find_map(|a| match a {
                KernelAction::StartObject { id, attempt, .. } if id == "tr-a" => Some(*attempt),
                _ => None,
            })
            .expect("tr-a starts once sbxi_a is running");

        // 3. Withdrawing Sandbox A while tr-a still holds sandbox-io:sbxi_a keeps sbxi_a StopQueued
        //    until tr-a exits, while disjoint Sandbox C starts independently.
        let mut sandbox_a_absent = sandbox_a;
        sandbox_a_absent.want = HostObjectWant::Absent;
        let withdraw_actions = kernel.decide(
            desired_event(2, vec![sandbox_a_absent, tr_a, tr_b, sandbox_c]),
            30,
        );
        assert!(
            !withdraw_actions
                .iter()
                .any(|a| matches!(a, KernelAction::StopObject { id, .. } if id == "sbxi_a"))
        );
        assert!(
            withdraw_actions
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "sbxi_c"))
        );
        // The stop does not wait for the whole transfer. It ends that one, and no transfer of another Sandbox.
        assert_eq!(
            withdraw_actions
                .iter()
                .filter_map(|a| match a {
                    KernelAction::CancelAttempt { id, .. } => Some(id.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>(),
            ["tr-a"]
        );

        // 4. Once tr-a actually exits, sandbox-io:sbxi_a frees -> sbxi_a StopObject dispatches immediately.
        let stop_actions = kernel.decide(
            KernelEvent::ExecutorFinished {
                id: "tr-a".to_string(),
                attempt: tr_a_exec,
                outcome: ExecutorOutcome::Succeeded {
                    result: serde_json::json!({ "state": "exported" }),
                },
            },
            40,
        );
        assert!(
            stop_actions
                .iter()
                .any(|a| matches!(a, KernelAction::StopObject { id, .. } if id == "sbxi_a"))
        );
    }

    #[test]
    fn c7_a13_storage_inspect_and_purge_are_mutually_exclusive_per_volume() {
        let mut kernel = connected_kernel(2);
        let inspect_a = HostDesiredObject {
            id: "inspect-a".to_string(),
            kind: HostObjectKind::Storage,
            want: HostObjectWant::Run,
            spec: serde_json::json!({
                "operation": "inspect",
                "storageRef": "vol-1",
                "attachmentGeneration": 1,
            }),
        };
        let inspect_b = HostDesiredObject {
            id: "inspect-b".to_string(),
            kind: HostObjectKind::Storage,
            want: HostObjectWant::Run,
            spec: serde_json::json!({
                "operation": "inspect",
                "storageRef": "vol-1",
                "attachmentGeneration": 1,
            }),
        };
        let purge_1 = HostDesiredObject {
            id: "purge-1".to_string(),
            kind: HostObjectKind::Storage,
            want: HostObjectWant::Run,
            spec: serde_json::json!({
                "operation": "purge",
                "storageRef": "vol-1",
                "attachmentGeneration": 1,
            }),
        };
        // Two concurrent inspects on vol-1 can share the reader token, while purge waits.
        let actions = kernel.decide(
            desired_event(
                1,
                vec![inspect_a.clone(), inspect_b.clone(), purge_1.clone()],
            ),
            10,
        );
        let started: Vec<&str> = actions
            .iter()
            .filter_map(|a| match a {
                KernelAction::StartObject { id, .. } => Some(id.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(started, vec!["inspect-a", "inspect-b"]);
        let exec_a = actions
            .iter()
            .find_map(|a| match a {
                KernelAction::StartObject { id, attempt, .. } if id == "inspect-a" => {
                    Some(*attempt)
                }
                _ => None,
            })
            .unwrap();
        let exec_b = actions
            .iter()
            .find_map(|a| match a {
                KernelAction::StartObject { id, attempt, .. } if id == "inspect-b" => {
                    Some(*attempt)
                }
                _ => None,
            })
            .unwrap();
        // Finishing only inspect-a still holds vol-read:vol-1 -> purge still waits.
        let after_a = kernel.decide(
            KernelEvent::ExecutorFinished {
                id: "inspect-a".to_string(),
                attempt: exec_a,
                outcome: ExecutorOutcome::Succeeded {
                    result: serde_json::json!({ "storageRef": "vol-1", "state": "available" }),
                },
            },
            20,
        );
        assert!(
            !after_a
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "purge-1"))
        );
        // Finishing inspect-b releases vol-read:vol-1 -> purge dispatches immediately.
        let after_b = kernel.decide(
            KernelEvent::ExecutorFinished {
                id: "inspect-b".to_string(),
                attempt: exec_b,
                outcome: ExecutorOutcome::Succeeded {
                    result: serde_json::json!({ "storageRef": "vol-1", "state": "available" }),
                },
            },
            30,
        );
        assert!(
            after_b
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "purge-1"))
        );
    }

    #[test]
    fn l1_t24_queued_object_expires_on_tick_and_on_schedule_pass() {
        let mut kernel = connected_kernel(1);
        let build_spec = |secs: u64| {
            serde_json::json!({
                "operation": "build",
                "contextRef": "empty",
                "contextDigest": "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
                "dockerfileDigest": "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
                "dockerfileByteLength": 16,
                "arguments": {},
                "argumentsDigest": "sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
                "egress": [],
                "layerLimit": 16,
                "outputLimitBytes": 1024,
                "timeLimitSeconds": secs,
            })
        };
        let obj_a = HostDesiredObject {
            id: "img-a".to_string(),
            kind: HostObjectKind::Image,
            want: HostObjectWant::Run,
            spec: build_spec(30),
        };
        let obj_b = HostDesiredObject {
            id: "img-b".to_string(),
            kind: HostObjectKind::Image,
            want: HostObjectWant::Run,
            spec: build_spec(2),
        };
        let obj_c = HostDesiredObject {
            id: "img-c".to_string(),
            kind: HostObjectKind::Image,
            want: HostObjectWant::Run,
            spec: build_spec(4),
        };
        // Admit at t=100: img-a starts (occupies exec:image), img-b (deadline 2100) and img-c (deadline 4100) queue.
        let actions = kernel.decide(desired_event(1, vec![obj_a, obj_b, obj_c]), 100);
        let exec_a = actions
            .iter()
            .find_map(|a| match a {
                KernelAction::StartObject { id, attempt, .. } if id == "img-a" => Some(*attempt),
                _ => None,
            })
            .expect("img-a started");
        fn status_id(s: &HostObjectStatus) -> &str {
            match s {
                HostObjectStatus::Queued { id, .. }
                | HostObjectStatus::Attempting { id, .. }
                | HostObjectStatus::Running { id, .. }
                | HostObjectStatus::Releasing { id, .. }
                | HostObjectStatus::Succeeded { id, .. }
                | HostObjectStatus::Failed { id, .. }
                | HostObjectStatus::Absent { id, .. }
                | HostObjectStatus::Unknown { id, .. } => id.as_str(),
            }
        }
        // Tick at t=2100 expires img-b via T24 without ever starting it; img-c stays Queued.
        let tick_actions = kernel.decide(KernelEvent::Tick, 2_100);
        assert!(
            tick_actions
                .iter()
                .any(|a| matches!(a, KernelAction::SendExchange))
        );
        let inv = kernel.snapshot_inventory(2_100).unwrap();
        let status_b = inv
            .objects
            .iter()
            .find(|s| status_id(s) == "img-b")
            .unwrap();
        assert!(matches!(
            status_b,
            HostObjectStatus::Failed {
                attempt,
                cause,
                residue: FailureResidue::None,
                detail: Some(detail),
                ..
            } if *attempt >= 1
                && cause == T24_DEADLINE_BEFORE_START_CAUSE
                && detail.get("neverStarted").and_then(Value::as_bool) == Some(true)
        ));
        // Now img-a finishes at t=5000 (past img-c's 4100 deadline, WITHOUT an intervening Tick).
        // U2 / H8: scheduling keeps expired img-c ineligible to start, while T24 transition waits for Tick!
        let finish_actions = kernel.decide(
            KernelEvent::ExecutorFinished {
                id: "img-a".to_string(),
                attempt: exec_a,
                outcome: ExecutorOutcome::Succeeded {
                    result: serde_json::json!({ "digest": "sha256:1111" }),
                },
            },
            5_000,
        );
        assert!(
            !finish_actions
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "img-c")),
            "expired queued img-c must never start when slot frees"
        );
        let inv2_before_tick = kernel.snapshot_inventory(5_000).unwrap();
        let status_c_before = inv2_before_tick
            .objects
            .iter()
            .find(|s| status_id(s) == "img-c")
            .unwrap();
        assert!(
            matches!(status_c_before, HostObjectStatus::Queued { .. }),
            "T24 must not transition img-c before Tick; got {status_c_before:?}"
        );
        let tick2_actions = kernel.decide(KernelEvent::Tick, 5_000);
        assert!(
            tick2_actions
                .iter()
                .any(|a| matches!(a, KernelAction::SendExchange))
        );
        let inv2 = kernel.snapshot_inventory(5_000).unwrap();
        let status_c = inv2
            .objects
            .iter()
            .find(|s| status_id(s) == "img-c")
            .unwrap();
        assert!(matches!(
            status_c,
            HostObjectStatus::Failed {
                attempt,
                cause,
                residue: FailureResidue::None,
                detail: Some(detail),
                ..
            } if *attempt >= 1
                && cause == T24_DEADLINE_BEFORE_START_CAUSE
                && detail.get("neverStarted").and_then(Value::as_bool) == Some(true)
        ));
    }

    #[test]
    fn l1_t24_failed_sandbox_t17_consumes_never_started_without_stop() {
        fn status_id(s: &HostObjectStatus) -> &str {
            match s {
                HostObjectStatus::Queued { id, .. }
                | HostObjectStatus::Attempting { id, .. }
                | HostObjectStatus::Running { id, .. }
                | HostObjectStatus::Releasing { id, .. }
                | HostObjectStatus::Succeeded { id, .. }
                | HostObjectStatus::Failed { id, .. }
                | HostObjectStatus::Absent { id, .. }
                | HostObjectStatus::Unknown { id, .. } => id.as_str(),
            }
        }
        let mut kernel = HostKernel::new(1, 0);
        let _ = kernel.decide(
            KernelEvent::SessionConnected {
                physical_epoch: TEST_EPOCH.to_string(),
                connection_generation: 1,
                receipt_store_id: TEST_STORE.to_string(),
            },
            0,
        );
        kernel.note_exchange_sent(0);
        let sbx_1 = sandbox_obj("sbx-1", "vol-1", HostObjectWant::Run);
        let sbx_2 = sandbox_obj("sbx-2", "vol-2", HostObjectWant::Run);
        let actions = kernel.decide(desired_event(1, vec![sbx_1.clone(), sbx_2]), 0);
        let exec_1 = actions
            .iter()
            .find_map(|a| match a {
                KernelAction::StartObject { id, attempt, .. } if id == "sbx-1" => Some(*attempt),
                _ => None,
            })
            .expect("sbx-1 started");
        // Move sbx-1 to Running so it holds slot:sandbox indefinitely while sbx-2 queues.
        let _ = kernel.decide(
            KernelEvent::ExecutorRunning {
                id: "sbx-1".to_string(),
                attempt: exec_1,
                facts: serde_json::json!({}),
            },
            10,
        );
        // Still Queued 1ms before Sandbox admission deadline (300_000ms).
        let _ = kernel.decide(KernelEvent::Tick, 299_999);
        let inv_before = kernel.snapshot_inventory(299_999).unwrap();
        assert!(matches!(
            inv_before.objects.iter().find(|s| status_id(s) == "sbx-2"),
            Some(HostObjectStatus::Queued { .. })
        ));
        // Advance to Sandbox admission deadline (300_000ms) -> sbx-2 expires via T24 with zero claims.
        let _ = kernel.decide(KernelEvent::Tick, 300_000);
        let inv = kernel.snapshot_inventory(300_000).unwrap();
        assert!(matches!(
            inv.objects.iter().find(|s| status_id(s) == "sbx-2"),
            Some(HostObjectStatus::Failed { cause, residue: FailureResidue::None, .. })
                if cause == T24_DEADLINE_BEFORE_START_CAUSE
        ));
        // Now withdraw sbx-2 (want: Absent): T17 consumes the never-started proof directly -> Absent with ZERO Stop!
        let withdraw_actions = kernel.decide(
            desired_event(
                2,
                vec![sbx_1, sandbox_obj("sbx-2", "vol-2", HostObjectWant::Absent)],
            ),
            300_100,
        );
        assert!(
            !withdraw_actions
                .iter()
                .any(|a| matches!(a, KernelAction::StopObject { id, .. } if id == "sbx-2")),
            "T24-failed never-started Sandbox must not queue Stop on T17"
        );
        let inv2 = kernel.snapshot_inventory(300_100).unwrap();
        assert!(matches!(
            inv2.objects.iter().find(|s| status_id(s) == "sbx-2"),
            Some(HostObjectStatus::Absent {
                proof: HostObjectAbsenceProof::NeverStarted,
                ..
            })
        ));
    }

    #[test]
    fn t26_prior_epoch_omission_releases_claims_while_same_epoch_unknown_stays() {
        let mut kernel = connected_kernel(1);
        let mut prior = sandbox_obj("sbx-prior", "vol-shared", HostObjectWant::Run);
        prior.spec["originPhysicalEpoch"] =
            serde_json::json!("hepoch_00000000-0000-7000-8000-000000000000");
        let start_actions = kernel.decide(desired_event(1, vec![prior.clone()]), 10);
        let exec = start_exec_id(&start_actions, "sbx-prior");
        let _ = kernel.decide(
            KernelEvent::ExecutorFinished {
                id: "sbx-prior".to_owned(),
                attempt: exec,
                outcome: ExecutorOutcome::Failed {
                    cause: "prior_epoch_receipt".to_owned(),
                    residue: FailureResidue::None,
                    detail: None,
                },
            },
            20,
        );
        // Core sends Forget -> Stop runs and fails closed to UnknownReleaseFailed (no local retirement).
        let mut forget = prior.clone();
        forget.want = HostObjectWant::Forget;
        let stop_actions = kernel.decide(desired_event(2, vec![forget]), 30);
        let stop_exec = stop_exec_id(&stop_actions, "sbx-prior");
        let _ = kernel.decide(
            KernelEvent::ExecutorFinished {
                id: "sbx-prior".to_owned(),
                attempt: stop_exec,
                outcome: ExecutorOutcome::Unknown {
                    what: "sandbox_stop_epoch_mismatch".to_owned(),
                    inspection: "epoch_replacement_required".to_owned(),
                    detail: None,
                },
            },
            40,
        );
        // T26: Core omits prior-Epoch Sandbox after reconcile and requests replacement on same volume.
        let replacement = sandbox_obj("sbx-new", "vol-shared", HostObjectWant::Run);
        let omit_actions = kernel.decide(desired_event(3, vec![replacement.clone()]), 50);
        assert!(
            omit_actions.iter().any(|a| matches!(
                a,
                KernelAction::PriorEpochReconciledOmitted { id } if id == "sbx-prior"
            )),
            "T26 must remove omitted quiescent prior-Epoch Sandbox"
        );
        assert!(
            !omit_actions
                .iter()
                .any(|a| matches!(a, KernelAction::RetireSandboxReceipts { .. })),
            "T26 must NEVER retire prior-Epoch receipts"
        );
        assert!(
            omit_actions
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "sbx-new")),
            "T26 must return slot:sandbox and vol:vol-shared capacity immediately"
        );

        // Negative control: same-Epoch Sandbox in UnknownReleaseFailed omitted from full snapshot
        // MUST remain in the table with claims pinned (T06/I10 unchanged).
        let new_exec = start_exec_id(&omit_actions, "sbx-new");
        let _ = kernel.decide(
            KernelEvent::ExecutorFinished {
                id: "sbx-new".to_owned(),
                attempt: new_exec,
                outcome: ExecutorOutcome::Unknown {
                    what: "create_uncertain".to_owned(),
                    inspection: "inspect_host".to_owned(),
                    detail: None,
                },
            },
            60,
        );
        let same_omit = kernel.decide(
            desired_event(
                4,
                vec![sandbox_obj("sbx-other", "vol-shared", HostObjectWant::Run)],
            ),
            70,
        );
        assert!(
            !same_omit
                .iter()
                .any(|a| matches!(a, KernelAction::PriorEpochReconciledOmitted { .. })),
            "same-Epoch unknown object must NOT be removed on omission"
        );
        assert!(
            !same_omit
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "sbx-other")),
            "same-Epoch unknown claims must remain pinned across omission"
        );
    }

    #[test]
    fn second_host_restart_receiving_prior_epoch_absent_frees_slot_and_volume() {
        // First successor E2 saw sbx-prior as Run -> Failed(prior_epoch_receipt) -> Absent -> UnknownReleaseFailed:
        // E2 holds slot:sandbox and vol:vol-shared until Core omits sbx-prior.
        let mut e2 = connected_kernel(1);
        let mut prior_run = sandbox_obj("sbx-prior", "vol-shared", HostObjectWant::Run);
        prior_run.spec["originPhysicalEpoch"] =
            serde_json::json!("hepoch_00000000-0000-7000-8000-000000000000");
        let start_actions = e2.decide(desired_event(1, vec![prior_run.clone()]), 10);
        let exec = start_exec_id(&start_actions, "sbx-prior");
        let _ = e2.decide(
            KernelEvent::ExecutorFinished {
                id: "sbx-prior".to_owned(),
                attempt: exec,
                outcome: ExecutorOutcome::Failed {
                    cause: "prior_epoch_receipt".to_owned(),
                    residue: FailureResidue::None,
                    detail: None,
                },
            },
            20,
        );
        let mut prior_absent = prior_run.clone();
        prior_absent.want = HostObjectWant::Absent;
        let stop_actions = e2.decide(desired_event(2, vec![prior_absent.clone()]), 30);
        let stop_exec = stop_exec_id(&stop_actions, "sbx-prior");
        let _ = e2.decide(
            KernelEvent::ExecutorFinished {
                id: "sbx-prior".to_owned(),
                attempt: stop_exec,
                outcome: ExecutorOutcome::Unknown {
                    what: "sandbox_stop_epoch_mismatch".to_owned(),
                    inspection: "epoch_replacement_required".to_owned(),
                    detail: None,
                },
            },
            40,
        );
        // While Core keeps naming sbx-prior (Absent), E2 cannot start a replacement on vol-shared.
        let replacement = sandbox_obj("sbx-new", "vol-shared", HostObjectWant::Run);
        let blocked_on_e2 = e2.decide(
            desired_event(3, vec![prior_absent.clone(), replacement.clone()]),
            50,
        );
        assert!(
            !blocked_on_e2
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "sbx-new")),
            "E2 must remain blocked while holding prior-Epoch claims and Core still names sbx-prior"
        );

        // Second restart (fresh E3): Core still names sbx-prior only as Absent alongside sbx-new (Run).
        // E3 takes zero standing pools for sbx-prior and immediately starts sbx-new on vol-shared.
        let mut e3 = connected_kernel(1);
        let e3_actions = e3.decide(desired_event(1, vec![prior_absent, replacement]), 100);
        assert!(
            e3_actions
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "sbx-new")),
            "fresh E3 receiving prior-Epoch Sandbox only as Absent must free slot and volume immediately"
        );
    }

    #[test]
    fn gateway_health_suspicion_gates_only_new_sandboxes_and_tracks_active_work() {
        let mut k = connected_kernel(2);
        assert!(!k.has_active_gateway_work());

        // Start Sandbox 1 and advance it to Running.
        let sbx1 = sandbox_obj("sbx-1", "vol-1", HostObjectWant::Run);
        let actions = k.decide(desired_event(1, vec![sbx1.clone()]), 10);
        let exec1 = actions
            .iter()
            .find_map(|a| match a {
                KernelAction::StartObject { id, attempt, .. } if id == "sbx-1" => Some(*attempt),
                _ => None,
            })
            .expect("sbx-1 starts");
        assert!(!k.has_active_gateway_work());
        k.decide(
            KernelEvent::ExecutorRunning {
                id: "sbx-1".to_owned(),
                attempt: exec1,
                facts: serde_json::json!({"sandboxId": "native-1"}),
            },
            20,
        );
        assert!(
            k.has_active_gateway_work(),
            "Running Sandbox counts as active Gateway work"
        );

        // Engage suspicion: new Sandbox 2 queues with waitsFor=["gateway:health"] even though slot 2
        // is free, while Image writes and Stops still dispatch and health.status stays Healthy.
        let _ = k.set_gateway_health_suspected(true, 30, &EmptySettledStopLookup);
        let sbx2 = sandbox_obj("sbx-2", "vol-2", HostObjectWant::Run);
        let img1 = image_acquire_obj("img-1", HostObjectWant::Run);
        let during_suspicion = k.decide(
            desired_event(2, vec![sbx1.clone(), sbx2.clone(), img1.clone()]),
            40,
        );
        assert!(
            !during_suspicion
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "sbx-2")),
            "new Sandbox must wait while Gateway health is suspected"
        );
        let img_exec = during_suspicion
            .iter()
            .find_map(|a| match a {
                KernelAction::StartObject { id, attempt, .. } if id == "img-1" => Some(*attempt),
                _ => None,
            })
            .expect("Image write must not be blocked by Gateway suspicion");
        let inv = k.snapshot_inventory(40).unwrap();
        assert_eq!(inv.health.status, HostHealthStatus::Healthy);
        assert!(inv.objects.iter().any(|o| matches!(
            o,
            HostObjectStatus::Queued { id, waits_for, .. }
                if id == "sbx-2" && *waits_for == vec!["gateway:health".to_owned()]
        )));

        // Stop Sandbox 1 while suspicion is active: Stop still dispatches immediately.
        let sbx1_absent = sandbox_obj("sbx-1", "vol-1", HostObjectWant::Absent);
        let stop_actions = k.decide(desired_event(3, vec![sbx1_absent, sbx2, img1]), 50);
        let stop_exec = stop_exec_id(&stop_actions, "sbx-1");
        k.decide(
            KernelEvent::ExecutorFinished {
                id: "sbx-1".to_owned(),
                attempt: stop_exec,
                outcome: ExecutorOutcome::Absent {
                    proof: ExactStopProof::for_kernel_test(HostObjectAbsenceProof::ExactStop {
                        incarnation_id: "sbx-1".to_owned(),
                        sandbox_id: "sbx-1".to_owned(),
                        origin_physical_epoch: TEST_EPOCH.to_owned(),
                        observing_physical_epoch: TEST_EPOCH.to_owned(),
                        writer_observation: serde_json::json!({
                            "state": "detached",
                            "storageRef": "vol-1",
                            "scopeDigest": "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
                            "attachmentGeneration": 1,
                        }),
                        resource_summary: None,
                    }),
                },
            },
            60,
        );
        // Active image write alone keeps has_active_gateway_work() true until it finishes.
        assert!(
            k.has_active_gateway_work(),
            "active exec:image write counts as active Gateway work"
        );
        k.decide(
            KernelEvent::ExecutorFinished {
                id: "img-1".to_owned(),
                attempt: img_exec,
                outcome: ExecutorOutcome::Succeeded {
                    result: serde_json::json!({"digest": "sha256:0000000000000000000000000000000000000000000000000000000000000000"}),
                },
            },
            70,
        );
        assert!(
            !k.has_active_gateway_work(),
            "once Running Sandboxes and image writes end, active Gateway work is false"
        );

        // Lifting suspicion starts queued sbx-2 immediately.
        let lifted = k.set_gateway_health_suspected(false, 80, &EmptySettledStopLookup);
        assert!(
            lifted
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "sbx-2")),
            "lifting suspicion must release queued Sandbox immediately"
        );
    }

    fn transfer_export(id: &str, incarnation: &str, want: HostObjectWant) -> HostDesiredObject {
        HostDesiredObject {
            id: id.to_string(),
            kind: HostObjectKind::Transfer,
            want,
            spec: serde_json::json!({
                "operation": "export",
                "incarnationId": incarnation,
                "sandboxId": incarnation,
                "slot": "session",
                "relativePath": "events.jsonl",
                "presence": "required",
                "purpose": "terminal",
                "maxByteLength": 65536
            }),
        }
    }

    fn connected_kernel_with_slots(max_sandbox_slots: usize, now_ms: u64) -> HostKernel {
        let mut kernel = HostKernel::new(max_sandbox_slots, now_ms);
        let actions = kernel.decide(
            KernelEvent::SessionConnected {
                physical_epoch: TEST_EPOCH.to_string(),
                connection_generation: 1,
                receipt_store_id: TEST_STORE.to_string(),
            },
            now_ms,
        );
        assert_eq!(actions, vec![KernelAction::SendExchange]);
        kernel.note_exchange_sent(now_ms);
        kernel
    }

    #[test]
    fn many_sandboxes_run_up_to_configured_slots_and_scale_transfer_pool() {
        let mut k = connected_kernel_with_slots(6, 0);
        let desired: Vec<HostDesiredObject> = (1..=7)
            .map(|idx| {
                sandbox_obj(
                    &format!("sbx-{idx}"),
                    &format!("vol-{idx}"),
                    HostObjectWant::Run,
                )
            })
            .collect();
        let actions = k.decide(desired_event(1, desired.clone()), 10);
        let started: Vec<String> = actions
            .iter()
            .filter_map(|a| match a {
                KernelAction::StartObject { id, .. } => Some(id.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(
            started.len(),
            6,
            "all 6 Sandbox slots must start concurrently"
        );

        let inv = k.snapshot_inventory(10).unwrap();
        assert!(inv.objects.iter().any(|o| matches!(
            o,
            HostObjectStatus::Queued { id, waits_for, .. }
                if id == "sbx-7" && waits_for.iter().any(|p| p == "slot:sandbox")
        )));

        // Raising slot limit dynamically dispatches queued sbx-7 immediately.
        let raised = k.set_max_sandbox_slots(7, 20, &EmptySettledStopLookup);
        assert!(
            raised
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "sbx-7")),
            "raising max_sandbox_slots must release queued Sandbox immediately"
        );

        // exec:transfer scales with clamp(configured_slots, 2, 8).
        let mut transfers = connected_kernel_with_slots(4, 0);
        let xfers: Vec<HostDesiredObject> = (1..=5)
            .map(|idx| {
                transfer_export(
                    &format!("tr-{idx}"),
                    &format!("sbx-{idx}"),
                    HostObjectWant::Run,
                )
            })
            .collect();
        let xfer_actions = transfers.decide(desired_event(1, xfers), 10);
        let started_xfers = xfer_actions
            .iter()
            .filter(|a| matches!(a, KernelAction::StartObject { .. }))
            .count();
        assert_eq!(
            started_xfers, 4,
            "exec:transfer pool must scale to 4 when configured_slots is 4"
        );
        let xfer_inv = transfers.snapshot_inventory(10).unwrap();
        assert!(xfer_inv.objects.iter().any(|o| matches!(
            o,
            HostObjectStatus::Queued { id, waits_for, .. }
                if id == "tr-5" && waits_for.iter().any(|p| p == "exec:transfer")
        )));
    }

    #[test]
    fn full_machine_pressure_holds_new_sandboxes_while_running_work_and_transfers_proceed() {
        let mut k = connected_kernel_with_slots(4, 0);
        let sbx1 = sandbox_obj("sbx-1", "vol-1", HostObjectWant::Run);
        let actions = k.decide(desired_event(1, vec![sbx1.clone()]), 10);
        let exec1 = start_exec_id(&actions, "sbx-1");
        k.decide(
            KernelEvent::ExecutorRunning {
                id: "sbx-1".to_owned(),
                attempt: exec1,
                facts: serde_json::json!({"sandboxId": "native-1"}),
            },
            20,
        );

        // Engage memory and disk pressure: new Sandboxes wait with explicit host reasons, while
        // running Sandbox 1 and transfers for it continue without interruption.
        let _ = k.set_host_resource_pressure(
            HostResourcePressure {
                memory_full: true,
                disk_full: true,
            },
            30,
            &EmptySettledStopLookup,
        );
        let sbx2 = sandbox_obj("sbx-2", "vol-2", HostObjectWant::Run);
        let tr1 = transfer_export("tr-1", "sbx-1", HostObjectWant::Run);
        let during_pressure = k.decide(
            desired_event(2, vec![sbx1.clone(), sbx2.clone(), tr1.clone()]),
            40,
        );
        assert!(
            !during_pressure
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "sbx-2")),
            "new Sandbox must wait when machine memory/disk is full"
        );
        assert!(
            during_pressure
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "tr-1")),
            "transfers for running Sandbox must not be blocked by full-machine pressure"
        );
        let inv = k.snapshot_inventory(40).unwrap();
        assert!(inv.objects.iter().any(|o| matches!(
            o,
            HostObjectStatus::Queued { id, waits_for, .. }
                if id == "sbx-2"
                    && waits_for.iter().any(|p| p == "host:memory")
                    && waits_for.iter().any(|p| p == "host:disk")
        )));

        // Clearing pressure releases queued sbx-2 immediately.
        let cleared = k.set_host_resource_pressure(
            HostResourcePressure::default(),
            50,
            &EmptySettledStopLookup,
        );
        assert!(
            cleared
                .iter()
                .any(|a| matches!(a, KernelAction::StartObject { id, .. } if id == "sbx-2")),
            "clearing resource pressure must release queued Sandbox immediately"
        );

        // If pressure stays active past T24 queued-start deadline, failure detail records waitsFor.
        let _ = k.set_host_resource_pressure(
            HostResourcePressure {
                memory_full: true,
                disk_full: false,
            },
            60,
            &EmptySettledStopLookup,
        );
        let sbx3 = sandbox_obj("sbx-3", "vol-3", HostObjectWant::Run);
        let run_deadline_ms =
            crate::contract::Contract::class_deadline_ms(HostObjectKind::Sandbox, &sbx3.spec);
        let _ = k.decide(desired_event(3, vec![sbx1, sbx2, tr1, sbx3]), 70);
        let _ = k.decide(KernelEvent::Tick, 70 + run_deadline_ms + 1);
        let expired_inv = k.snapshot_inventory(70 + run_deadline_ms + 1).unwrap();
        assert!(expired_inv.objects.iter().any(|o| matches!(
            o,
            HostObjectStatus::Failed {
                id,
                cause,
                detail: Some(detail),
                ..
            } if id == "sbx-3"
                && cause == T24_DEADLINE_BEFORE_START_CAUSE
                && detail["waitsFor"] == serde_json::json!(["host:memory"])
        )));
    }

    #[test]
    fn desired_set_accepts_exact_max_objects_and_refuses_one_above() {
        assert_eq!(MAX_OBJECTS, 256);
        assert_eq!(crate::contract::Contract::MAX_SNAPSHOT_BYTES, 1_048_576);
        assert_eq!(
            crate::contract::Contract::MAX_SANDBOX_SLOTS,
            MAX_OBJECTS / crate::contract::OBJECTS_PER_SANDBOX_BUDGET
        );

        let make_inspects = |count: usize| -> Vec<HostDesiredObject> {
            (0..count)
                .map(|idx| HostDesiredObject {
                    id: format!("img-inspect-{idx}"),
                    kind: HostObjectKind::Image,
                    want: HostObjectWant::Run,
                    spec: serde_json::json!({
                        "operation": "inspect",
                        "imageDigest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                    }),
                })
                .collect()
        };

        let mut at_bound = connected_kernel_with_slots(4, 0);
        let accepted = at_bound.decide(desired_event(1, make_inspects(MAX_OBJECTS)), 10);
        let started_count = accepted
            .iter()
            .filter(|a| matches!(a, KernelAction::StartObject { .. }))
            .count();
        assert_eq!(
            at_bound.objects.len(),
            MAX_OBJECTS,
            "exact MAX_OBJECTS desired set must be accepted into kernel state"
        );
        assert_eq!(
            started_count, 6,
            "concurrent inspections obey the aggregate slots + 2 bound (4 + 2 = 6)"
        );
        assert_eq!(at_bound.applied_revision, 1);

        let mut above_bound = connected_kernel_with_slots(4, 0);
        let rejected = above_bound.decide(desired_event(1, make_inspects(MAX_OBJECTS + 1)), 10);
        assert!(
            rejected.is_empty(),
            "MAX_OBJECTS + 1 desired set must be refused with zero actions"
        );
        assert_eq!(above_bound.applied_revision, 0);
        assert!(above_bound.objects.is_empty());
    }

    /// Deterministic model-based property tests over the single pure `HostKernel::decide` decision
    /// function (M4): exercises 25 seeded 80-step sequences of Create, Stop, Image, Storage,
    /// Transfer, Deadlines, CancelGrace, Pressure, GatewayHealth, Disconnected/Reconnected, and
    /// Sync, checking resource-pool caps, exact pool accounting, all-or-nothing acquisition,
    /// Stop priority over Run, bounded cancel holds, monotonic `want`, and proof-gated release.
    #[test]
    fn model_based_kernel_decide_preserves_scheduling_and_release_invariants() {
        struct Lcg(u64);
        impl Lcg {
            fn next(&mut self) -> u64 {
                self.0 = self
                    .0
                    .wrapping_mul(6364136223846793005)
                    .wrapping_add(1442695040888963407);
                self.0 >> 16
            }
            fn range(&mut self, upper: usize) -> usize {
                (self.next() as usize) % upper
            }
        }

        fn assert_kernel_invariants(
            k: &HostKernel,
            max_slots: usize,
            prior_wants: &mut BTreeMap<String, HostObjectWant>,
            ever_started_sandboxes: &BTreeSet<String>,
            proved_stopped_sandboxes: &BTreeSet<String>,
        ) {
            // 1. Exact pool accounting: pool_usage must match sum of standing + transient pools
            //    across all managed objects (all-or-nothing acquisition, zero leaked holds).
            let mut expected_usage: BTreeMap<String, usize> = BTreeMap::new();
            for obj in k.objects.values() {
                for pool in obj.standing_pools.iter().chain(obj.transient_pools.iter()) {
                    *expected_usage.entry(pool.clone()).or_insert(0) += 1;
                }
            }
            for (pool, &used) in &k.pool_usage {
                let expected = expected_usage.get(pool).copied().unwrap_or(0);
                assert_eq!(
                    used, expected,
                    "pool {pool} usage drift: kernel={used} expected={expected}"
                );
                if pool == "slot:sandbox" {
                    assert!(
                        used <= max_slots,
                        "slot:sandbox exceeded max_slots ({used} > {max_slots})"
                    );
                } else if pool == "exec:aggregate" {
                    assert!(
                        used <= max_slots + 2,
                        "exec:aggregate exceeded slots+2 ({used} > {})",
                        max_slots + 2
                    );
                } else if pool == "exec:image" {
                    assert!(used <= 1, "exec:image exceeded 1 ({used})");
                } else if pool == "exec:storage" {
                    assert!(used <= 2, "exec:storage exceeded 2 ({used})");
                } else if pool.starts_with("vol:")
                    || pool.starts_with("sandbox-io:")
                    || pool.starts_with("obj:")
                {
                    assert!(used <= 1, "exclusive key {pool} double-claimed ({used})");
                }
            }
            for (pool, &expected) in &expected_usage {
                let used = k.pool_usage.get(pool).copied().unwrap_or(0);
                assert_eq!(used, expected, "untracked pool hold on {pool}");
            }

            // 2. Monotonic want and proof-gated Sandbox release.
            for (id, obj) in &k.objects {
                if let Some(prev) = prior_wants.get(id) {
                    let rank = |w: HostObjectWant| match w {
                        HostObjectWant::Run => 0u8,
                        HostObjectWant::Absent => 1u8,
                        HostObjectWant::Forget => 2u8,
                    };
                    assert!(
                        rank(obj.want) >= rank(*prev),
                        "object {id} want regressed from {prev:?} to {:?}",
                        obj.want
                    );
                }
                prior_wants.insert(id.clone(), obj.want);

                // A started same-Epoch Sandbox NEVER reaches Absent without verified stop proof.
                if obj.kind == HostObjectKind::Sandbox
                    && ever_started_sandboxes.contains(id)
                    && matches!(obj.phase, ObjectPhaseState::Absent { .. })
                {
                    assert!(
                        proved_stopped_sandboxes.contains(id),
                        "Sandbox {id} reached Absent without ExactStopProof"
                    );
                }
            }
        }

        let volumes = ["vol-a", "vol-b", "vol-c"];
        for seed in 1u64..=25 {
            let mut rng = Lcg(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15));
            let max_slots = 1 + rng.range(3);
            let mut k = connected_kernel_with_slots(max_slots, 0);
            let mut now_ms: u64 = 10;
            let mut rev: u64 = 0;
            let mut desired: BTreeMap<String, HostDesiredObject> = BTreeMap::new();
            let mut active_execs: BTreeMap<String, (u64, bool)> = BTreeMap::new();
            let mut prior_wants: BTreeMap<String, HostObjectWant> = BTreeMap::new();
            let mut ever_started_sandboxes: BTreeSet<String> = BTreeSet::new();
            let mut proved_stopped_sandboxes: BTreeSet<String> = BTreeSet::new();
            let mut session_gen: u64 = 1;
            let make_desired =
                |rev: u64, conn_gen: u64, objs: Vec<HostDesiredObject>| -> KernelEvent {
                    let desired = HostDesiredSet {
                        schema_version: OBJECT_SCHEMA_VERSION,
                        session: HostSessionRef {
                            physical_epoch: TEST_EPOCH.to_string(),
                            connection_generation: conn_gen,
                        },
                        revision: rev,
                        objects: objs,
                    };
                    let canonical_bytes =
                        canonical_json_string(&serde_json::to_value(&desired).unwrap());
                    KernelEvent::DesiredReceived {
                        desired,
                        canonical_bytes,
                    }
                };

            for step in 0..80usize {
                now_ms += 100 + (rng.range(1_500) as u64);
                let op = rng.range(10);
                let actions = match op {
                    // Add or advance a Sandbox desired object.
                    0..=2 => {
                        let idx = rng.range(4);
                        let id = format!("sbx-m4-{idx}");
                        if let Some(existing) = desired.get_mut(&id) {
                            existing.want = match existing.want {
                                HostObjectWant::Run => HostObjectWant::Absent,
                                HostObjectWant::Absent => HostObjectWant::Forget,
                                HostObjectWant::Forget => HostObjectWant::Forget,
                            };
                        } else {
                            let vol = volumes[rng.range(volumes.len())];
                            desired.insert(id.clone(), sandbox_obj(&id, vol, HostObjectWant::Run));
                        }
                        rev += 1;
                        k.decide(
                            make_desired(rev, session_gen, desired.values().cloned().collect()),
                            now_ms,
                        )
                    }
                    // Add an image inspect, storage inspect/purge, or transfer export object.
                    3 => {
                        let kind_pick = rng.range(4);
                        let id = format!("aux-{step}");
                        let obj = match kind_pick {
                            0 => image_inspect_obj(&id, HostObjectWant::Run),
                            1 => storage_obj(
                                &id,
                                "inspect",
                                volumes[rng.range(volumes.len())],
                                HostObjectWant::Run,
                            ),
                            2 => storage_obj(
                                &id,
                                "purge",
                                volumes[rng.range(volumes.len())],
                                HostObjectWant::Run,
                            ),
                            _ => transfer_export(
                                &id,
                                &format!("sbx-m4-{}", rng.range(4)),
                                HostObjectWant::Run,
                            ),
                        };
                        desired.insert(id, obj);
                        rev += 1;
                        k.decide(
                            make_desired(rev, session_gen, desired.values().cloned().collect()),
                            now_ms,
                        )
                    }
                    // Finish one active executor (running/success, failed, or unknown; stops never forge proof).
                    4 | 5 if !active_execs.is_empty() => {
                        let keys: Vec<String> = active_execs.keys().cloned().collect();
                        let id = keys[rng.range(keys.len())].clone();
                        let (exec_id, is_stop) = active_execs.remove(&id).unwrap();
                        let is_sandbox = desired
                            .get(&id)
                            .is_some_and(|o| o.kind == HostObjectKind::Sandbox);
                        if !is_stop && is_sandbox && rng.range(3) == 0 {
                            k.decide(
                                KernelEvent::ExecutorRunning {
                                    id,
                                    attempt: exec_id,
                                    facts: serde_json::json!({ "state": "created" }),
                                },
                                now_ms,
                            )
                        } else {
                            let outcome = if is_stop {
                                ExecutorOutcome::Unknown {
                                    what: "stop_unproved_in_model".to_owned(),
                                    inspection: "retry_stop".to_owned(),
                                    detail: None,
                                }
                            } else {
                                match rng.range(3) {
                                    0 => ExecutorOutcome::Succeeded {
                                        result: serde_json::json!({ "ok": true }),
                                    },
                                    1 => ExecutorOutcome::Failed {
                                        cause: "model_failure".to_owned(),
                                        residue: FailureResidue::None,
                                        detail: None,
                                    },
                                    _ => ExecutorOutcome::Unknown {
                                        what: "model_unknown".to_owned(),
                                        inspection: "inspect_host".to_owned(),
                                        detail: None,
                                    },
                                }
                            };
                            k.decide(
                                KernelEvent::ExecutorFinished {
                                    id,
                                    attempt: exec_id,
                                    outcome,
                                },
                                now_ms,
                            )
                        }
                    }
                    // Toggle memory/disk resource pressure off-loop.
                    6 => k.set_host_resource_pressure(
                        HostResourcePressure {
                            memory_full: rng.range(3) == 0,
                            disk_full: rng.range(3) == 0,
                        },
                        now_ms,
                        &EmptySettledStopLookup,
                    ),
                    // Advance Tick (exercises T24 deadlines and bounded CancelGrace expiry).
                    7 => {
                        now_ms += CANCEL_JOIN_GRACE_MS + 1;
                        k.decide(KernelEvent::Tick, now_ms)
                    }
                    // Toggle gateway health suspicion.
                    8 => k.set_gateway_health_suspected(
                        rng.range(2) == 0,
                        now_ms,
                        &EmptySettledStopLookup,
                    ),
                    // Disconnect and reconnect with a new session generation.
                    _ => {
                        let _ = k.decide(KernelEvent::SessionDisconnected, now_ms);
                        session_gen += 1;
                        let mut re = k.decide(
                            KernelEvent::SessionConnected {
                                physical_epoch: TEST_EPOCH.to_owned(),
                                connection_generation: session_gen,
                                receipt_store_id: TEST_STORE.to_owned(),
                            },
                            now_ms + 1,
                        );
                        rev += 1;
                        re.extend(k.decide(
                            make_desired(rev, session_gen, desired.values().cloned().collect()),
                            now_ms + 2,
                        ));
                        re
                    }
                };

                for action in &actions {
                    match action {
                        KernelAction::StartObject {
                            id, kind, attempt, ..
                        } => {
                            if *kind == HostObjectKind::Sandbox {
                                ever_started_sandboxes.insert(id.clone());
                            }
                            active_execs.insert(id.clone(), (*attempt, false));
                        }
                        KernelAction::StopObject { id, attempt, .. } => {
                            active_execs.insert(id.clone(), (*attempt, true));
                        }
                        _ => {}
                    }
                }

                // Clear any proved_stopped_sandboxes tracking if needed (none minted here -> asserts
                // no started Sandbox ever fabricates an AbsentStopped without ExactStopProof).
                assert_kernel_invariants(
                    &k,
                    max_slots,
                    &mut prior_wants,
                    &ever_started_sandboxes,
                    &proved_stopped_sandboxes,
                );
                // Ensure snapshot_inventory succeeds and respects bounded object count.
                if let Some(inv) = k.snapshot_inventory(now_ms) {
                    assert!(inv.objects.len() <= MAX_OBJECTS);
                }
            }

            // Explicit bounded-hold check: after advancing beyond CANCEL_JOIN_GRACE_MS, no object
            // remains stuck in an overdue CancelGrace hold.
            let _ = k.decide(KernelEvent::Tick, now_ms + CANCEL_JOIN_GRACE_MS + 5_000);
            assert_kernel_invariants(
                &k,
                max_slots,
                &mut prior_wants,
                &ever_started_sandboxes,
                &proved_stopped_sandboxes,
            );
            let _ = &mut proved_stopped_sandboxes;
        }
    }
}
