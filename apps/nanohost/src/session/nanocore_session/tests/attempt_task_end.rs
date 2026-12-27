//! A session task that fails ends its session before anyone can read its result.
//!
//! Each case names one real task of a session attempt, so a task that is started without the
//! guard fails its own case. The HTTP/2 driver has its witnesses in the live inspection tests.

use super::*;
use crate::boundary_tests::session_test_peer::FixtureRoot;

fn failure() -> OuterSessionFailure {
    OuterSessionFailure::reconnect(
        OuterSessionStage::Poll,
        OuterSessionOperation::None,
        None,
        "fixture task failed",
        None,
    )
}

/// Starts one guarded task and reports whether the session had ended when the result was released.
/// `None` means that the task ended without a result.
async fn ended_at_release(
    liveness: &SessionLiveness,
    policy: AttemptTaskTripPolicy,
    work: impl Future<Output = Result<(), OuterSessionFailure>> + Send + 'static,
    abort: bool,
) -> Option<bool> {
    let (release, released) = tokio::sync::oneshot::channel();
    let at_release = liveness.clone();
    let task = spawn_guarded_attempt_task(
        "fixture.task",
        liveness.clone(),
        policy,
        failure,
        |_| failure(),
        || {},
        work,
        move |_| {
            let _ = release.send(at_release.is_closed());
        },
        || async {},
    );
    if abort {
        tokio::task::yield_now().await;
        task.abort();
    }
    released.await.ok()
}

#[tokio::test]
async fn a_failed_task_ends_its_session_before_its_result_is_released() {
    let policy = || AttemptTaskTripPolicy::OnErrorOrAbort {
        invalidate_epoch: false,
    };

    let live = SessionLiveness::new_standalone();
    assert_eq!(
        ended_at_release(&live, policy(), async { Ok(()) }, false).await,
        Some(false)
    );
    assert!(!live.is_closed(), "a successful task keeps the session");

    let failed = SessionLiveness::new_standalone();
    assert_eq!(
        ended_at_release(&failed, policy(), async { Err(failure()) }, false).await,
        Some(true)
    );

    let panicked = SessionLiveness::new_standalone();
    let work = async { panic!("fixture panic") };
    assert_eq!(
        ended_at_release(&panicked, policy(), work, false).await,
        None
    );
    assert!(panicked.is_closed(), "a panic ends the session");

    let cancelled = SessionLiveness::new_standalone();
    let work = std::future::pending();
    assert_eq!(
        ended_at_release(&cancelled, policy(), work, true).await,
        None
    );
    assert!(cancelled.is_closed(), "a cancelled task ends the session");

    let driver = SessionLiveness::new_standalone();
    assert_eq!(
        ended_at_release(
            &driver,
            AttemptTaskTripPolicy::AlwaysReconnect,
            async { Ok(()) },
            false
        )
        .await,
        Some(true),
        "the connection driver ends the session on every exit"
    );
}

/// One admitted session over a real HTTP/2 connection whose server gives every later request this status.
async fn session_answered_with(
    status: u16,
) -> (EstablishedOuterSession, tokio::task::JoinHandle<()>) {
    let (client_io, server_io) = tokio::io::duplex(65536);
    let server = tokio::spawn(async move {
        let mut connection = h2::server::handshake(server_io).await.unwrap();
        let mut admission = None;
        while let Some(Ok((_request, mut respond))) = connection.accept().await {
            if admission.is_none() {
                let response = Response::builder().status(200).body(()).unwrap();
                admission = Some(respond.send_response(response, false).unwrap());
            } else {
                let response = Response::builder().status(status).body(()).unwrap();
                respond.send_response(response, true).unwrap();
            }
        }
    });
    let (sender, connection) = h2::client::handshake(client_io).await.unwrap();
    let driver = tokio::spawn(async move {
        let _ = connection.await;
    });
    let mut ready = sender.clone().ready().await.unwrap();
    let request = Request::builder()
        .uri("http://nanocore.test/admission")
        .body(())
        .unwrap();
    let (response, admission_request) = ready.send_request(request, false).unwrap();
    let admission_response = response.await.unwrap().into_body();
    let session = EstablishedOuterSession {
        generation: 1,
        effective_slot_count: 1,
        sender,
        _admission_request: admission_request,
        _admission_response: admission_response,
        _inspection_lifetime: None,
        connection_abort: driver.abort_handle(),
        liveness: SessionLiveness::new_standalone(),
        admitted: Arc::new(AtomicBool::new(true)),
    };
    (session, server)
}

/// Runs one exchange, and tells its result and whether the session ended with it.
async fn exchange_answered_with(status: u16) -> (ExchangeResult, bool) {
    let (session, server) = session_answered_with(status).await;
    let sender = SessionSender::new(
        session.sender.clone(),
        session.liveness.state_word(),
        session.liveness.epoch_cancel(),
    );
    let (result, _abort) = session.spawn_exchange(
        MemberFailureSignal::new(),
        "http://nanocore.test".to_owned(),
        sender,
        inventory(1, 1, serde_json::json!([])),
    );
    let (_, result) = result.await.expect("the exchange reports its result");
    let closed = session.is_closed();
    server.abort();
    (result, closed)
}

#[tokio::test]
async fn a_refused_exchange_ends_its_session() {
    let (result, closed) = exchange_answered_with(409).await;
    assert!(result.is_err());
    assert!(closed);
}

#[tokio::test]
async fn an_exchange_that_core_did_not_store_keeps_its_session() {
    let (result, closed) = exchange_answered_with(503).await;
    assert!(matches!(result, Ok(ExchangeAnswer::NotStored)));
    assert!(!closed);
}

#[tokio::test]
async fn a_failed_readiness_commit_ends_its_session() {
    let (session, server) = session_answered_with(409).await;
    let result = session
        .spawn_commit_readiness(|| Err((failure(), ())))
        .await
        .expect("the commit reports its result");
    assert!(result.is_err());
    assert!(session.is_closed());
    server.abort();
}

/// A real receipt store below `root`. Without its directory it cannot record a readiness.
fn receipts_in(root: &std::path::Path) -> crate::exec_core::SharedReceiptStore {
    let (context, _) = test_outer_credentials();
    let store = crate::exec_core::ReceiptStore::open(
        &root.join("receipts"),
        &root.join("volume"),
        &root.join("rebuild"),
        &context,
        TEST_PHYSICAL_EPOCH,
    )
    .expect("open receipt store");
    crate::exec_core::SharedReceiptStore::try_new(store).expect("share receipts")
}

#[tokio::test]
async fn a_failed_handshake_or_readiness_write_ends_its_session() {
    let root = FixtureRoot::new("task-end");
    let receipts = receipts_in(&root.0);

    let member_failure = MemberFailureSignal::new();
    let mut attempt = SessionAttempt::new(&member_failure, &receipts, None, |_| {});
    let result = attempt
        .spawn_handshake(member_failure, |_| async { Err(failure()) })
        .await
        .expect("the handshake reports its result");
    assert!(result.is_err());
    assert!(attempt.liveness.is_closed());

    std::fs::remove_dir_all(root.0.join("receipts")).expect("lose the receipt store");
    let liveness = SessionLiveness::new_standalone();
    let (register, registered) = std::sync::mpsc::channel();
    readiness_ack::ReadinessAckRecorder::new(receipts, liveness.clone(), move |slot| {
        register.send(slot).expect("register the write");
    })
    .record(readiness_ack::VerifiedReadinessAck::for_test(1));
    let (result, task) = registered.recv().expect("the write is registered");
    assert!(result.await.expect("the write reports its result").is_err());
    assert!(liveness.is_closed());
    task.await.expect("the write task ends");
}
