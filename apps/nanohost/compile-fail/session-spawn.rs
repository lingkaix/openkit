// The session facade may expose the owner, not its task creation helper.
// Calls to public runtime spawns are checked by check-host-session-rules.mjs.
#[allow(dead_code)]
fn check_attempt_owner(attempt: &nanocore_session::SessionAttempt) {
    let _owner = attempt.outer_handle();
}
use nanocore_session::spawn_guarded_attempt_task as _; //~ CR2-private-spawn E0603 spawn_guarded_attempt_task
