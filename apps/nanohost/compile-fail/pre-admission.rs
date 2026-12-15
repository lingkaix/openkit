// Before the readiness write, main can check for end but cannot get a sender.
let _: bool = established.is_closed();
let _ = established.live_session_sender(); //~ R2-4-pre-admission E0599 live_session_sender
let _: fn(&crate::session::SessionSender) -> bool = crate::session::SessionSender::is_closed;
let _ = crate::session::SessionSender::from_session_parts; //~ R2-4-constructor E0599 from_session_parts
let _ = crate::session::SessionSender::new; //~ R2-4-private E0624 new
