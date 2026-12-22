//! H1 qualification through the real session owner, H2 listener and production dispatcher.

use crate::boundary_tests::session_test_peer::{AppPeer, FixtureRoot, session_inputs};
use crate::epoch_runtime::EpochCoordinator;
use std::future::poll_fn;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::AsyncWriteExt;
use tokio::time::Instant;

const TICK: Duration = Duration::from_millis(10);
const STALL_LIMIT: Duration = Duration::from_millis(100);

/// Millisecond buckets through the limit, plus overflow. Keep the exact maxima.
struct LoopProbe {
    delays: [u64; 102],
    longest_poll: Duration,
    max_delay: Duration,
}

impl LoopProbe {
    fn new() -> Self {
        Self {
            delays: [0; 102],
            longest_poll: Duration::ZERO,
            max_delay: Duration::ZERO,
        }
    }

    fn percentile_ms(&self, per_mille: u64) -> usize {
        let total = self.delays.iter().sum::<u64>();
        assert!(total > 0, "the owner never serviced a probe tick");
        let rank = (total * per_mille).div_ceil(1000);
        let mut count = 0;
        self.delays
            .iter()
            .position(|n| {
                count += n;
                count >= rank
            })
            .unwrap()
    }

    /// Drive the probe on the owner's own stack. A separate task can run during block_in_place.
    async fn observe<T>(&mut self, owner: impl Future<Output = T>) -> T {
        tokio::pin!(owner);
        let mut due = Instant::now() + TICK;
        let wake = tokio::time::sleep_until(due);
        tokio::pin!(wake);
        poll_fn(|cx| {
            let start = Instant::now();
            let result = owner.as_mut().poll(cx);
            let end = Instant::now();
            self.longest_poll = self.longest_poll.max(end - start);
            // Include every missed tick, even when this poll returns a terminal error.
            while due <= end {
                let late = end - due;
                self.max_delay = self.max_delay.max(late);
                self.delays[late.as_nanos().div_ceil(1_000_000).min(101) as usize] += 1;
                due += TICK;
            }
            if wake.deadline() != due {
                wake.as_mut().reset(due);
            }
            if wake.as_mut().poll(cx).is_ready() {
                cx.waker().wake_by_ref();
            }
            result
        })
        .await
    }
}

/// The owner must account for the entire gap, even on the final poll.
#[tokio::test(start_paused = true)]
async fn owner_counts_missed_ticks() {
    let mut probe = LoopProbe::new();
    probe.observe(tokio::time::advance(15 * TICK)).await;
    assert_eq!(probe.longest_poll, 15 * TICK);
    assert_eq!(probe.max_delay, 14 * TICK);
    assert_eq!(probe.delays.iter().sum::<u64>(), 15);
    assert_eq!(probe.delays[101], 4);
    assert_eq!(probe.percentile_ms(990), 101);
}

/// The normal pull checks the same path. The 75 s case also enforces the loop budget.
#[test]
fn image_pull_keeps_the_session_responsive() {
    crate::epoch_runtime::tests::on_create_fixture_stack(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap()
            .block_on(crate::exec_core::test_points::scope_poll_sends(
                exercise_pull(),
            ));
    });
}

async fn exercise_pull() {
    let delay = match std::env::var("OPENKIT_SLOW_PULL") {
        Err(std::env::VarError::NotPresent) => Duration::ZERO,
        Ok(value) if value == "1" => Duration::from_secs(75),
        _ => panic!("set OPENKIT_SLOW_PULL=1 for the full H1 qualification"),
    };
    let root = FixtureRoot(std::env::temp_dir().join(format!(
        "openkit-pull-{}-{}",
        std::process::id(),
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos(),
    )));
    let host_root = root.0.join("host");
    std::fs::create_dir_all(&host_root).unwrap();
    let (entered, manifest) = tokio::sync::oneshot::channel();
    let (digest, _registry_lock, _registry) =
        crate::workers::session_registry(delay, entered).await;
    let (mut coordinator, _) = EpochCoordinator::collection_fixture(&host_root);
    let reads = coordinator.fixture_empty_stop_daemon(&host_root);
    coordinator.fixture_invalidation_reports(&host_root);
    let image_probe = host_root.join("image-probe");
    std::fs::write(
        &image_probe,
        format!("#!/bin/sh\nprintf '%s\\n' '{digest}'\n"),
    )
    .unwrap();
    std::fs::set_permissions(&image_probe, std::fs::Permissions::from_mode(0o700)).unwrap();
    coordinator.fixture_image_probe(image_probe);
    coordinator
        .persistent_volumes_handle()
        .set_fixture_prepared_layout(crate::durable_store::tests::prepared_layout(&digest));
    let (run, unused_id, _gateway) =
        crate::boundary_tests::test_support::session_fixture::slow_pull_sibling(&mut coordinator, &host_root).await;
    let sibling_id = run["id"].as_str().unwrap().to_owned();
    let setup = serde_json::json!({"digest":digest,"spec":run["spec"]}).to_string();

    let core = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../nanocore");
    let mut peer = AppPeer::start(&core, &root.0, "nanohost-slow-pull-peer.ts", Some(&setup));
    let address = peer
        .read_with_timeout("native listener", Duration::from_secs(90))
        .await;
    // Wake Core from the registry, even if the session owner is blocked. The first
    // private daemon census is downstream of Stop closing the sibling's ingress.
    let mut pipe = peer.process.stdin.take().unwrap();
    let triggered = Arc::new(OnceLock::new());
    let armed = triggered.clone();
    let sibling = tokio::spawn(async move {
        manifest.await.unwrap();
        let sent = Instant::now();
        let baseline = reads.load(std::sync::atomic::Ordering::Relaxed);
        armed.set(sent).unwrap();
        pipe.write_all(b"manifest\n").await.unwrap();
        let census = tokio::time::timeout(Duration::from_secs(1), async {
            while reads.load(std::sync::atomic::Ordering::Relaxed) == baseline {
                tokio::time::sleep(TICK).await;
            }
        })
        .await;
        (
            pipe,
            census.is_ok() && sent.elapsed() <= Duration::from_secs(1),
        )
    });
    let host = crate::run_sessions_fixture(
        session_inputs(&host_root, &address),
        coordinator,
        None,
        Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
    );
    // Run this read on the session stack, including time waiting for HostControl.
    let lookup = Arc::new(OnceLock::new());
    let observed_lookup = lookup.clone();
    let query = unused_id.clone();
    let host = crate::exec_core::test_points::ON_WITHDRAWAL.scope(
        Box::new(move |id, index| {
            if id == sibling_id {
                let sent = triggered.get().expect("sibling withdrawn before manifest");
                let (status, record) = index.lookup(&query);
                observed_lookup
                    .set((query.clone(), status, record.is_some(), sent.elapsed()))
                    .expect("sibling withdrawn twice");
            }
        }),
        host,
    );
    let mut probe = LoopProbe::new();
    let (report, ended, end) = {
        let observed = probe.observe(Box::pin(host));
        let outcome = peer.read_with_timeout("image preparation", delay + Duration::from_secs(20));
        tokio::pin!(observed, outcome);
        tokio::select! {
            failure = &mut observed => {
                let end = Instant::now();
                (outcome.await, Some(failure.unwrap_err().to_string()), end)
            },
            report = &mut outcome => (report, None, Instant::now()),
        }
    };
    let (last, max) =
        crate::exec_core::test_points::read_poll_sends().expect("no outbound command poll");
    let send_gap = max.max(end - last);
    let (_pipe, stop_started) = sibling.await.unwrap();
    peer.process.kill().await.unwrap();
    eprintln!(
        "H1 {report} send_gap={send_gap:?} stop_started={stop_started} host_end={ended:?} longest_poll={:?} max_delay={:?} ticks={} p99_ms={} p999_ms={} (101=overflow)",
        probe.longest_poll,
        probe.max_delay,
        probe.delays.iter().sum::<u64>(),
        probe.percentile_ms(990),
        probe.percentile_ms(999)
    );
    assert_eq!(report["admissions"], 1);
    assert_eq!(report["commands"], 1);
    assert_eq!(report["results"], 1);
    assert!(report["elapsedMs"].as_f64().unwrap() >= delay.as_secs_f64() * 1000.0);
    assert_eq!(report["status"], 204, "Core must accept session readiness");
    assert_eq!(report["readyAtResult"], true);
    assert_eq!(report["outcome"], "prepared");
    assert!(ended.is_none());
    assert_eq!(report["stop"], "deleted");
    let (key, status, present, elapsed) = lookup.get().expect("missing sibling receipt lookup");
    eprintln!("H1 receipt={status} present={present} elapsed={elapsed:?}");
    assert_eq!(key, &unused_id);
    assert_eq!(*status, "absent");
    assert!(!present);
    assert!(
        stop_started,
        "no fresh sibling Stop census within one second"
    );
    assert!(send_gap <= Duration::from_secs(10));
    assert!(report["maxGapMs"].as_f64().unwrap() <= 10_000.0);
    if !delay.is_zero() {
        let manifest = report["manifestAtMs"].as_f64().unwrap();
        let receipt = elapsed.as_secs_f64() * 1000.0;
        let stop = report["stopMs"].as_f64().unwrap();
        assert!(receipt <= 1000.0);
        // Handoff precedes manifest entry. Both replies must arrive before
        // even the earliest possible end of the registry delay.
        assert!(manifest >= 0.0 && manifest + stop.max(receipt) < delay.as_secs_f64() * 1000.0);
        assert!(report["polls"].as_u64().unwrap() > 0);
        assert!(probe.longest_poll <= STALL_LIMIT);
        assert!(probe.max_delay <= STALL_LIMIT);
        assert!(probe.percentile_ms(990) <= 20);
        assert!(probe.percentile_ms(999) <= 50);
    }
}
