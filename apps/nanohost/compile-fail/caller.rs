// The legal pass removes only lines tagged with an expected diagnostic.
// These are sibling callers with exactly the same inputs in both builds.
use crate::attempt_runtime::{AttemptRuntime, JoinTicket};
use crate::exec_ctx::ExecCtx;
use crate::host_control::{AttemptKey, ControlEvent, SandboxFacts};
use crate::host_kernel::ExecutorOutcome;
use crate::object_contract::{HostDesiredObject, HostObjectAbsenceProof};
use crate::receipt_store::SharedReceiptStore;
use crate::sandbox_worker::OwnerControlBridge;
use crate::staging::RevocableView;

fn replay(runtime: &AttemptRuntime, key: AttemptKey, result: ExecutorOutcome) {
    let _active = runtime.active_attempt_count();
    let _ = (&key, &result);
    runtime.emit_completed_replay_notice(key, result, Default::default(), crate::host_control::AttemptResidue::None, None); //~ A03 E0599 emit_completed_replay_notice
}

async fn late_facts(owner: &OwnerControlBridge, key: AttemptKey, facts: SandboxFacts, ctx: &ExecCtx) {
    let _ = ctx.check();
    let _ = (owner, &key, &facts);
    let _ = owner.mark_running(key, serde_json::Value::Null, Some(facts), None, ctx).await; //~ A04 E0599 mark_running
}

async fn request(owner: &OwnerControlBridge, key: AttemptKey, desired: HostDesiredObject, ctx: &ExecCtx) {
    let request = desired.spec["createRequestId"].as_str().unwrap();
    let _ = (owner, &key, request, ctx.check());
    owner.set_sandbox_create_request(key, request.to_owned(), ctx).await; //~ A05 E0599 set_sandbox_create_request
}

fn operator() {
    let proof = HostObjectAbsenceProof::OperatorFence { attestation_ref: String::new() };
    let _wire = serde_json::to_value(&proof).unwrap();
    let _release = ExecutorOutcome::Absent { proof }; //~ A06 E0308 mismatched
}

fn process(runtime: &AttemptRuntime, ticket: JoinTicket) {
    let _ = (runtime.active_attempt_count(), ticket.key());
    let _ = runtime.reap(ticket); //~ A09 E0599 reap
}

fn joined(ticket: JoinTicket) {
    let _key = ticket.key();
    let _ = ticket.mark_joined(true, Some(0)); //~ A09-join E0599 mark_joined
}

fn spawn_failure(key: AttemptKey) {
    let _clock = ControlEvent::Tick;
    let _ = &key;
    let _event = ControlEvent::SpawnFailed { key, loans: Default::default(), cause: String::new() }; //~ A11 E0599 SpawnFailed
}

fn settlement(store: &SharedReceiptStore, request: &str) {
    let _status = store.lookup_receipt(request);
    let _finish = <SharedReceiptStore as crate::guarded_mutation::ReceiptStoreAccess>::write_settled_async; //~ B08 E0576 write_settled_async
}

fn copy(view: &RevocableView) {
    let _state = view.is_sealed();
    let _text = view.with_unsealed_utf8(|s| String::from(s)); //~ B09-utf8 E0599 with_unsealed_utf8
    let _bytes = view.with_unsealed_bytes(|b| Vec::from(b)); //~ B09-bytes E0599 with_unsealed_bytes
}

async fn io(driver: &mut crate::SessionControlLoop, signal: &crate::epoch_coordinator::MemberFailureSignal) {
    let _ = (&driver, signal);
    let _ = std::future::ready(()).await;
    let _ = driver.drive_while(signal, None, None, std::future::ready(())).await; //~ B12 E0599 drive_while
}
