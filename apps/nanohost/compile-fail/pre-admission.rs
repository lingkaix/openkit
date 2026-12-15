// Before the readiness write, main can check for end but cannot get a sender.
let _: bool = established.is_closed();
let _ = established.live_session_sender(); //~ R2-4-pre-admission E0599 live_session_sender
let _ = crate::epoch_runtime::SessionSender::from_session_parts; //~ R2-4-constructor E0599|E0624 from_session_parts
