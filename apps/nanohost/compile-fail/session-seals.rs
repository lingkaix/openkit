// Check visibility separately: a privacy error can prevent move checking.
#[allow(dead_code)]
fn check_session_seals(live: &SessionLiveness) {
    let _: bool = live.is_closed();
    let _ = readiness_ack::VerifiedReadinessAck::from_204_eof(1); //~ CR2-mint E0624 from_204_eof
    let _ = session_publish_gate::try_publish; //~ CR2-publish E0603 try_publish
    fire_readiness_ack_hook(1); //~ CR2-old-ack E0425 fire_readiness_ack_hook
}
