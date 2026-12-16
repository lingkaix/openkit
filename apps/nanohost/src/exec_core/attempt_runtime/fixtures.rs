//! Test-only fixtures for `exec_core::attempt_runtime`.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::time::Instant;

use serde_json::Value;

use crate::contract::HostObjectKind;

use super::{
    AttemptExitNotice, AttemptGrant, AttemptKey, AttemptOp, AttemptProof, AttemptResidue,
    AttemptReturns, ExecCtx, ExecutorOutcome, MaterialRevocationScope, OwnerBudget, SandboxFacts,
};

impl AttemptGrant {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn for_unit_test(
        key: AttemptKey,
        kind: HostObjectKind,
        op: AttemptOp,
        spec: Value,
        budget: OwnerBudget,
        admitted_at: Instant,
        deadline_at: Instant,
        ctx: ExecCtx,
        sandbox_facts: Option<SandboxFacts>,
    ) -> Self {
        Self {
            key,
            kind,
            op,
            spec,
            budget,
            admitted_at,
            deadline_at,
            ctx,
            sandbox_facts,
            material_scope: MaterialRevocationScope::standalone(),
            _sealed: (),
        }
    }
}

impl AttemptExitNotice {
    pub(crate) fn returned_bridge_ready_for_test(&self) -> bool {
        self.returns.bridge.as_ref().is_some_and(|b| b.is_alive())
    }

    pub(crate) fn for_unit_test(
        key: AttemptKey,
        outcome: ExecutorOutcome,
        returns: AttemptReturns,
        residue: AttemptResidue,
        proof: Option<AttemptProof>,
    ) -> Self {
        Self::new(key, outcome, returns, residue, proof)
    }
}
