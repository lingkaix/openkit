// Inserted in nanocore_session.rs, the real parent of the private gates.
// This caller can consume one verified ACK but cannot mint one or reuse it.
#[allow(dead_code)]
fn check_ack_once(
    first: readiness_ack::ReadinessAckRecorder,
    _next: readiness_ack::ReadinessAckRecorder,
    ack: readiness_ack::VerifiedReadinessAck,
) {
    let _: u64 = ack.generation();
    first.record(ack);
    _next.record(ack); //~ CR2-ack-twice E0382 ack
}

#[allow(dead_code)]
fn check_recorder_once(
    recorder: readiness_ack::ReadinessAckRecorder,
    first: readiness_ack::VerifiedReadinessAck,
    _next: readiness_ack::VerifiedReadinessAck,
) {
    recorder.record(first);
    recorder.record(_next); //~ CR2-recorder-twice E0382 recorder
}
