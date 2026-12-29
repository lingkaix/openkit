//! Test-only fixtures for `exec_core::attempt_runtime`.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use serde_json::Value;

use crate::contract::HostObjectKind;

use super::{
    AttemptExitNotice, AttemptGrant, AttemptKey, AttemptOp, AttemptProof, AttemptResidue,
    AttemptReturns, ExecCtx, ExecutorOutcome, MaterialRevocationScope, OwnerBudget, SandboxFacts,
};

impl AttemptGrant {
    pub(crate) fn for_unit_test(
        key: AttemptKey,
        kind: HostObjectKind,
        op: AttemptOp,
        spec: Value,
        ctx: ExecCtx,
        sandbox_facts: Option<SandboxFacts>,
    ) -> Self {
        Self {
            key,
            kind,
            op,
            spec,
            ctx,
            sandbox_facts,
            material_scope: MaterialRevocationScope::standalone(),
            _sealed: (),
        }
    }
}

impl AttemptExitNotice {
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
