//! Each key runs in a fresh process. A stage parks only attempt 1; a second
//! admission cannot hide its durable result. Report unreachable keys separately.
use super::*;
use crate::exec_core::{EpochCancelToken, ReceiptStore};
use std::sync::atomic::Ordering::SeqCst;
use std::time::Instant;

const END_LIMIT: Duration = Duration::from_millis(20);
const ATTEMPT: usize = 1;

#[derive(Clone, Copy, Debug, PartialEq)]
enum Cause {
    H2,
    Child,
    Epoch,
    Drop,
    Restart,
    Writer,
    Accepted,
    Rejected,
    Reset,
    Pending,
}
use Cause::*;

#[derive(Clone, Copy)]
struct Cell {
    stage: Option<u8>,
    cause: Cause,
    after: bool,
    prior: u64,
}

impl Cell {
    fn key(self) -> String {
        let step = self.stage.map_or_else(
            || "reply".into(),
            |p| format!("P{p}.{}", if self.after { "after" } else { "before" }),
        );
        format!("{step}.{:?}.prior{}", self.cause, self.prior)
    }

    fn excluded(self) -> Option<&'static str> {
        let p = self.stage?;
        match self.cause {
            H2 | Restart if p == 0 && !self.after => Some("no H2 driver to observe peer end"),
            Drop if p == 7 => {
                Some("exclusive poll: cannot drop the driver inside synchronous publish")
            }
            Writer if p == 1 || (p == 6 && self.after) => None,
            Writer if p <= 6 => Some("no registered writer before verified 204 and record"),
            Writer => Some("successful writer already joined before publish"),
            _ => None,
        }
    }
}

// Use the libtest case name for child selection. The explicit key is also
// usable for a one-cell replay, without sharing hooks or sockets across cells.
fn row(stage: Option<u8>) {
    let causes: &[Cause] = if stage.is_some() {
        &[H2, Child, Epoch, Drop, Restart, Writer]
    } else {
        &[Accepted, Rejected, Reset, Pending]
    };
    let selected = std::env::var("NANOHOST_CR2_CELL").ok();
    let mut failures = Vec::new();
    let mut reachable = 0;
    let mut excluded = 0;
    for &cause in causes {
        for &after in if stage.is_some() {
            &[false, true][..]
        } else {
            &[false][..]
        } {
            for prior in [0, 7] {
                let cell = Cell {
                    stage,
                    cause,
                    after,
                    prior,
                };
                let key = cell.key();
                if selected.as_ref().is_some_and(|filter| *filter != key) {
                    continue;
                }
                if let Some(reason) = cell.excluded() {
                    println!("CR2 {key} unreachable: {reason}");
                    excluded += 1;
                    continue;
                }
                if selected.is_some() {
                    // Do not let a later H2 task run concurrently with the
                    // drop check. P6 alone parks a synchronous handshake task.
                    let mut runtime = if cause == Drop && stage != Some(6) {
                        tokio::runtime::Builder::new_current_thread()
                    } else {
                        let mut pool = tokio::runtime::Builder::new_multi_thread();
                        pool.worker_threads(4);
                        pool
                    };
                    runtime
                        .enable_all()
                        .build()
                        .unwrap()
                        .block_on(exercise(cell));
                    return;
                }
                reachable += 1;
                // This Linux-only suite must also report a stuck synchronous pause.
                let out = std::process::Command::new("timeout")
                    .arg("20s")
                    .arg(std::env::current_exe().unwrap())
                    .env("NANOHOST_CR2_CELL", &key)
                    .args([
                        "--exact",
                        std::thread::current().name().unwrap(),
                        "--test-threads=1",
                        "--nocapture",
                    ])
                    .output()
                    .unwrap();
                let stdout = String::from_utf8_lossy(&out.stdout);
                if out.status.success() && stdout.contains("1 passed") {
                    println!("CR2 {key} PASS");
                } else {
                    failures.push(key.clone());
                    println!(
                        "CR2 {key} FAIL {} {stdout} {}",
                        out.status,
                        String::from_utf8_lossy(&out.stderr)
                    );
                }
            }
        }
    }
    assert!(
        selected.is_none(),
        "no matching reachable cell: {selected:?}"
    );
    println!(
        "CR2 row={stage:?} pass={}/{} unreachable={excluded}",
        reachable - failures.len(),
        reachable
    );
    assert!(failures.is_empty(), "failed cells: {failures:?}");
}

macro_rules! rows {
    ($($test:ident: $stage:expr),+) => {
        $(#[test] fn $test() { row($stage); })+
    };
}

rows!(p0: Some(0), p1: Some(1), p2: Some(2), p3: Some(3), p4: Some(4),
    p5: Some(5), p6: Some(6), p7: Some(7), p8: Some(8), replies: None);

async fn exercise(cell: Cell) {
    let dir = root("matrix");
    let receipts = receipt_root(&dir.0);
    let (mut coordinator, _gateway, _) = reconnect_fixture(&receipts, &dir.0).await;
    let child = (cell.cause == Child).then(|| monitored_child(&mut coordinator, &dir.0));
    let epoch = coordinator.epoch_cancel_token();
    let physical = coordinator.physical_epoch().to_owned();
    let peer = CorePeer::listen(cell.prior as usize, true, move |r, _| {
        if r.path != READINESS {
            return exchange(r, 1, &[]);
        }
        match cell.cause {
            Rejected => Reply::Status(503),
            Reset => Reply::Reset,
            Pending => Reply::Pending,
            _ => Reply::Status(204),
        }
    })
    .await;
    let inputs = crate::tests::loopback_session_inputs(&dir.0, &peer.url);
    let context = inputs.selection_context.clone();
    let marker = inputs.rebuild_marker.clone();
    let volume = dir.0.join("unused-volumes");
    let open = || ReceiptStore::open(&receipts, &volume, &marker, &context, &physical);
    let mut store = open().unwrap();
    if cell.prior != 0 {
        store.record_readiness(cell.prior).unwrap();
    }
    let mut host = Host {
        future: Some(Box::pin(crate::run_sessions(
            inputs,
            coordinator,
            store,
            None,
            tokio::time::Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
        ))),
        ended: None,
    };
    let (guard, pause) = points::cr2_arm(ATTEMPT, cell.stage.unwrap_or(9), cell.after);
    let (early_end, published_at_hold, held, verified_at_hold) = if cell.stage.is_some() {
        // Prevent a ready writer from winning the select while P1 is parked.
        let writer = (cell.stage == Some(1) || cell.cause == Writer)
            .then(points::arm_readiness_write_before_record);
        if cell.cause == Drop {
            driving(&mut host, timeout(LIMIT, pause.wait_arrived()))
                .await
                .expect("stage not reached");
            let flag = points::first_session_liveness_closed_flag().unwrap();
            assert!(!flag.load(SeqCst));
            let start = Instant::now();
            drop(host.future.take());
            let at_return = flag.load(SeqCst);
            let mut observed = sample(start, &receipts);
            observed.0 &= at_return;
            pause.release();
            observed
        } else {
            // P6 and P7 are synchronous. The observer must never be the
            // blocked handshake or driver task.
            let observation = interrupt(
                cell,
                (guard, pause),
                peer,
                child,
                epoch,
                receipts.clone(),
                writer,
            );
            // A synchronous gate can strand its own woken observer in a
            // runtime worker's local queue. Poll from an independent thread.
            let observer = tokio::task::spawn_blocking(move || {
                tokio::runtime::Handle::current().block_on(observation)
            });
            let (observed, _peer) = finish_observation(&mut host, observer).await;
            if host.future.is_some() {
                finish(&mut host).await;
            }
            observed
        }
    } else {
        match cell.cause {
            Accepted => {
                driving(
                    &mut host,
                    until(|| peer.seen().iter().any(|r| r.path == EXCHANGE)),
                )
                .await;
                assert_eq!(
                    points::observed_session_connected_generations(),
                    [cell.prior + 1]
                );
            }
            Pending => {
                driving(&mut host, async {
                    until(|| peer.seen().iter().any(|r| r.path == READINESS)).await;
                    sleep(Duration::from_millis(180)).await;
                })
                .await;
                epoch.invalidate("matrix: no readiness reply");
                finish(&mut host).await;
            }
            Rejected | Reset => finish(&mut host).await,
            _ => unreachable!(),
        }
        assert_eq!(
            peer.seen().iter().filter(|r| r.path == READINESS).count(),
            1
        );
        assert_eq!(points::cr2_verified(ATTEMPT), cell.cause == Accepted);
        (
            true,
            cell.cause == Accepted,
            persisted_readiness(&receipts),
            cell.cause == Accepted,
        )
    };
    drop(host);
    // A live writer holds the store lock. Only retry that exact condition.
    let reopened = timeout(LIMIT, async {
        loop {
            match open() {
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    sleep(Duration::from_millis(5)).await
                }
                result => break result.unwrap(),
            }
        }
    })
    .await
    .expect("store writer did not release the lock");
    reopened.check_identity().unwrap();
    let generation = persisted_readiness(&receipts);
    let verified = points::cr2_verified(ATTEMPT);
    let expected = cell.prior + u64::from(verified && cell.cause != Writer);
    let connected = points::observed_session_connected_generations();
    let published =
        cell.cause == Accepted || cell.stage == Some(8) || (cell.stage == Some(7) && cell.after);
    let allowed = if published {
        vec![cell.prior + 1]
    } else {
        vec![]
    };
    let held_ok = held == cell.prior || (verified_at_hold && held == expected);
    let settled = cell.cause != Writer || points::outer_session_reconnect_decision_count() == 0;
    assert_eq!(
        (
            early_end,
            published_at_hold,
            held_ok,
            generation,
            connected,
            settled
        ),
        (true, published, true, expected, allowed, true),
        "{}: timely end, published, valid prior, reopened, Connected, settle; P6={verified_at_hold}/{verified} held={held}",
        cell.key()
    );
}

// Snapshots are taken with the gate still held. Use the detector's clock,
// not the time at which the observing task happened to be scheduled.
type Snapshot = (bool, bool, u64, bool);
fn sample(start: Instant, receipts: &Path) -> Snapshot {
    let flag = points::first_session_liveness_closed_flag().unwrap();
    while points::cr2_ended(ATTEMPT).is_none() && start.elapsed() < END_LIMIT {
        std::thread::yield_now();
    }
    let timely = flag.load(SeqCst)
        && points::cr2_ended(ATTEMPT)
            .is_some_and(|end| end.saturating_duration_since(start) <= END_LIMIT);
    let published = !points::observed_session_connected_generations().is_empty();
    (
        timely,
        published,
        persisted_readiness(receipts),
        points::cr2_verified(ATTEMPT),
    )
}

async fn interrupt(
    cell: Cell,
    gate: (points::PauseGuard, points::PauseController),
    peer: CorePeer,
    child: Option<std::process::ChildStdin>,
    epoch: EpochCancelToken,
    receipts: PathBuf,
    writer: Option<(points::PauseGuard, points::PauseController)>,
) -> (Snapshot, CorePeer) {
    let (_guard, pause) = gate;
    assert!(pause.wait_arrived_blocking(LIMIT), "stage not reached");
    let flag = points::first_session_liveness_closed_flag().unwrap();
    assert!(!flag.load(SeqCst), "target already ended");
    let (_monitor, cleanup) = points::arm_member_monitor_after_fail();
    let (_return_guard, returned) = points::arm_readiness_result_sent();
    let start = match cell.cause {
        H2 | Restart => {
            until(|| peer.first_connection.get().is_some()).await;
            if cell.cause == H2 {
                peer.first_connection.get().unwrap().abort();
            } else {
                // Core shutdown closes the listener AND its owned connection.
                peer.accept.abort();
            }
            until(|| points::cr2_detected(ATTEMPT).is_some()).await;
            points::cr2_detected(ATTEMPT).unwrap()
        }
        Epoch => {
            let start = Instant::now();
            epoch.invalidate("matrix epoch change");
            start
        }
        Child => {
            drop(child.unwrap());
            timeout(LIMIT, cleanup.wait_arrived())
                .await
                .expect("child exit");
            points::cr2_member_at(ATTEMPT)
        }
        Writer => {
            let (_, write) = writer.as_ref().unwrap();
            timeout(LIMIT, write.wait_arrived())
                .await
                .expect("registered writer");
            let id = receipts.join(".store-identity.json");
            let held = receipts.join("held-identity");
            std::fs::rename(&id, &held).unwrap();
            write.release();
            timeout(LIMIT, returned.wait_arrived())
                .await
                .expect("failed writer result");
            std::fs::rename(&held, &id).unwrap();
            points::cr2_writer_at(ATTEMPT)
        }
        _ => unreachable!(),
    };
    let snapshot = sample(start, &receipts);
    returned.release();
    cleanup.release();
    pause.release();
    (snapshot, peer)
}

async fn finish_observation(
    host: &mut Host,
    mut observer: tokio::task::JoinHandle<(Snapshot, CorePeer)>,
) -> (Snapshot, CorePeer) {
    tokio::select! {
        ended = host.future.as_mut().unwrap().as_mut() => {
            assert!(ended.is_err());
            host.future.take();
            observer.await.unwrap()
        }
        observed = &mut observer => observed.unwrap(),
    }
}

async fn finish(host: &mut Host) {
    let mut driver = host.future.take().unwrap();
    tokio::select! {
        result = driver.as_mut() => assert!(result.is_err()),
        _ = until(|| points::outer_session_reconnect_decision_count() > 0) => {},
    }
}

// Round 1: the first end includes its class, even when the detector
// cannot finish notifying waiters. These supplement the original 186 keys.
async fn terminal_exchange(publish: Option<bool>) {
    if run_in_child() {
        return;
    }
    let dir = root("cr2-terminal");
    let receipts = receipt_root(&dir.0);
    let (coordinator, _gateway, _) = reconnect_fixture(&receipts, &dir.0).await;
    // Unlike the single-dial matrix fixture, serve a healthy successor so
    // that a wrong retry is visible both at accept and at SessionConnected.
    let peer = CorePeer::start(|request, _| {
        if request.connection == 0 {
            Reply::Status(400)
        } else {
            exchange(request, 2, &[])
        }
    })
    .await;
    let mut host = witness_host(&receipts, &dir.0, &peer.url, coordinator);
    let observer = publish.map(|after| {
        let (guard, pause) = points::arm_session_end_publish(after);
        tokio::task::spawn_blocking(move || {
            let _guard = guard;
            assert!(
                pause.wait_arrived_blocking(LIMIT),
                "exchange end did not reach pause"
            );
            std::thread::sleep(Duration::from_millis(900));
            pause.release();
        })
    });
    let terminal = match timeout(
        Duration::from_millis(1800),
        host.future.as_mut().unwrap().as_mut(),
    )
    .await
    {
        Ok(result) => {
            assert!(result.is_err(), "unexpected successful Host exit");
            true
        }
        Err(_) => false,
    };
    if let Some(observer) = observer {
        observer.await.unwrap();
    }
    let first = points::first_session_end();
    let retries = points::outer_session_reconnect_decision_count();
    let dials = peer.dials.lock().unwrap().len();
    let connected = points::observed_session_connected_generations();
    let pause = match publish {
        None => 0,
        Some(false) => 1,
        Some(true) => 2,
    };
    println!(
        "U3 case=paused-{pause} first_end={first:?} terminal={terminal} restarts={retries} dials={dials} Connected={connected:?}"
    );
    assert_eq!(first, Some(("object exchange rejected", true)));
    assert_eq!((terminal, retries, dials, connected), (true, 0, 1, vec![1]));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn round1_exchange_400_before_publish() {
    terminal_exchange(Some(false)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn round1_exchange_400_after_publish() {
    terminal_exchange(Some(true)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn round1_exchange_400_unpaused() {
    terminal_exchange(None).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn round1_readiness_503_first_end() {
    if run_in_child() {
        return;
    }
    let dir = root("cr2-readiness-end");
    let receipts = receipt_root(&dir.0);
    let (coordinator, _gateway, _) = reconnect_fixture(&receipts, &dir.0).await;
    let peer = CorePeer::start_scripted(0, |_, _| Reply::Status(503)).await;
    let mut host = witness_host(&receipts, &dir.0, &peer.url, coordinator);
    let result = timeout(LIMIT, host.future.as_mut().unwrap().as_mut())
        .await
        .expect("terminal readiness rejection");
    assert!(result.is_err());
    assert!(peer.seen().iter().any(|request| request.path == READINESS));
    assert!(points::observed_session_connected_generations().is_empty());
    assert_eq!(persisted_readiness(&receipts), 0);
    let first = points::first_session_end();
    println!("U3 case=readiness-503 first_end={first:?}");
    assert_eq!(first, Some(("outer-session readiness rejected", true)));
}

// Round 2: the end is already visible to the session driver. Probe a new
// nested H2 request without polling the driver through cleanup or a redial.
async fn route_at_business_end(step: Option<u8>) {
    if run_in_child() {
        return;
    }
    let dir = root("cr2-route-end");
    let receipts = receipt_root(&dir.0);
    let (coordinator, _gateway, _) = reconnect_fixture(&receipts, &dir.0).await;
    let projection = coordinator.outer_route_projection();
    let peer = CorePeer::start(|request, log| match request.path.as_str() {
        ROUTE => Reply::Status(204),
        EXCHANGE if request.connection == 0 && log.iter().any(|r| r.path == ROUTE) => {
            Reply::Status(503)
        }
        EXCHANGE if request.connection == 0 => exchange(request, 1, &[]),
        _ => exchange(request, 2, &[]),
    })
    .await;
    let mut host = witness_host(&receipts, &dir.0, &peer.url, coordinator);
    driving(
        &mut host,
        until(|| !points::observed_session_connected_generations().is_empty()),
    )
    .await;
    let gate = step.map(points::arm_session_end_step);
    driving(&mut host, async {
        timeout(LIMIT, async {
            while nested_route(projection.clone()).await != Some(204) {
                sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("live route on the first connection");
        if let Some((_, pause)) = &gate {
            timeout(LIMIT, pause.wait_arrived())
                .await
                .expect("business end step");
        } else {
            until(|| points::first_session_end().is_some()).await;
        }
    })
    .await;
    let late = timeout(LIMIT, nested_route(projection))
        .await
        .expect("late route");
    let routes: Vec<_> = peer
        .seen()
        .iter()
        .filter(|r| r.path == ROUTE)
        .map(|r| r.connection)
        .collect();
    if let Some((_, pause)) = &gate {
        pause.release();
    }
    until(|| points::first_session_end().is_some()).await;
    assert_eq!(
        points::first_session_end(),
        Some(("object exchange temporarily unavailable", false))
    );
    println!("U3 case=route-503 step={step:?} late={late:?} routes={routes:?}");
    assert_eq!((late, routes), (None, vec![0]));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn r2_04_cr2_round2_route_after_end() {
    route_at_business_end(Some(0)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn r2_04_cr2_round2_route_after_closed() {
    route_at_business_end(Some(1)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn r2_04_cr2_round2_route_unpaused() {
    route_at_business_end(None).await;
}
