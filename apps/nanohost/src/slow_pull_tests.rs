//! An image pull never stops the Host from talking to Core or from stopping another Sandbox.

use crate::boundary_tests::session_test_peer::FixtureRoot;
use crate::boundary_tests::test_support::session_fixture::{
    CorePeer, Reply, exchange, idle_poll_answer, sandbox_with_polling_worker, status,
};
use crate::epoch_runtime::EpochCoordinator;
use serde_json::{Value, json};
use std::future::poll_fn;
use std::os::unix::fs::PermissionsExt;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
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

/// `OPENKIT_SLOW_PULL=1` holds the image back for 75 s and also enforces the loop budget.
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

/// What Core saw from the start of the pull to its result.
#[derive(Default)]
struct CoreView {
    /// When Core asked for the image, and the longest time without an exchange since then.
    asked: Option<Instant>,
    last_exchange: Option<Instant>,
    longest_gap: Duration,
    /// Exchanges that arrived while the registry held the image back.
    exchanges_during_pull: u64,
    sandbox: Value,
    image: Value,
    settled_after: Option<Duration>,
}

async fn exercise_pull() {
    let delay = match std::env::var("OPENKIT_SLOW_PULL") {
        Err(std::env::VarError::NotPresent) => Duration::ZERO,
        Ok(value) if value == "1" => Duration::from_secs(75),
        _ => panic!("set OPENKIT_SLOW_PULL=1 for the full qualification"),
    };
    let root = FixtureRoot::new("pull");
    let host_root = root.0.join("host");
    std::fs::create_dir_all(&host_root).unwrap();
    let (entered, pull_started) = tokio::sync::oneshot::channel();
    let (release_image, image_released) = tokio::sync::oneshot::channel();
    let (digest, _registry_lock, _registry) =
        crate::workers::session_registry(delay, entered, image_released).await;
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
        sandbox_with_polling_worker(&mut coordinator, &host_root).await;
    let sibling_id = run["id"].as_str().unwrap().to_owned();
    let mut stop = run.clone();
    stop["want"] = json!("absent");
    let image_id = "ab".repeat(32);
    let image = json!({
        "id": image_id, "kind": "image", "want": "run",
        "spec": {"operation": "acquire", "imageReference": format!("ghcr.io/openkit/worker@{digest}")},
    });

    // Core asks for the image when the sibling runs. It answers the next exchange only when the
    // pull has started, and asks for the Stop of the sibling in that answer.
    let view = Arc::new(Mutex::new(CoreView::default()));
    let core_view = Arc::clone(&view);
    let (ask_stop, stop_asked) = tokio::sync::oneshot::channel();
    let mut stop_asked = Some(stop_asked);
    let mut release_image = Some(release_image);
    let sibling = sibling_id.clone();
    let mut peer = CorePeer::start(move |seen, earlier| {
        if seen.path.ends_with("/worker-control/harness/poll") {
            return idle_poll_answer(seen, earlier);
        }
        let now = Instant::now();
        let mut view = core_view.lock().unwrap();
        let sandbox = status(seen, &sibling).cloned().unwrap_or_default();
        view.image = status(seen, &image_id).cloned().unwrap_or_default();
        let Some(asked) = view.asked else {
            if sandbox["phase"] != "running" {
                return exchange(seen, 1, std::slice::from_ref(&run));
            }
            view.asked = Some(now);
            view.last_exchange = Some(now);
            return exchange(seen, 2, &[run.clone(), image.clone()]);
        };
        let gap = now - view.last_exchange.replace(now).unwrap();
        view.longest_gap = view.longest_gap.max(gap);
        if release_image.is_some() {
            view.exchanges_during_pull += 1;
        }
        if sandbox["phase"] == "absent" {
            // The image stays back until the Stop is proved, so the order does not depend on time.
            if let Some(release) = release_image.take() {
                let _ = release.send(());
            }
        }
        if view.image["phase"] == "succeeded" && view.settled_after.is_none() {
            view.settled_after = Some(now - asked);
        }
        view.sandbox = sandbox;
        let wanted = [stop.clone(), image.clone()];
        match (stop_asked.take(), exchange(seen, 3, &wanted)) {
            (Some(gate), Reply::Json(body)) => Reply::Held(gate, body),
            (_, reply) => reply,
        }
    })
    .await;

    // The first private daemon census is downstream of Stop closing the sibling's ingress.
    let triggered = Arc::new(OnceLock::new());
    let armed = triggered.clone();
    let stop_start = tokio::spawn(async move {
        pull_started.await.unwrap();
        let sent = Instant::now();
        let baseline = reads.load(Ordering::Relaxed);
        armed.set(sent).unwrap();
        ask_stop.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(1), async {
            while reads.load(Ordering::Relaxed) == baseline {
                tokio::time::sleep(TICK).await;
            }
        })
        .await
        .is_ok()
    });
    let host = crate::run_sessions_fixture(
        crate::tests::loopback_session_inputs(&host_root, &peer.url),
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
                let sent = triggered.get().expect("sibling withdrawn before the pull");
                let (status, record) = index.lookup(&query);
                observed_lookup
                    .set((status, record.is_some(), sent.elapsed()))
                    .expect("sibling withdrawn twice");
            }
        }),
        host,
    );
    let mut probe = LoopProbe::new();
    let settled = async {
        while view.lock().unwrap().settled_after.is_none() {
            peer.version.changed().await.unwrap();
        }
    };
    tokio::select! {
        ended = probe.observe(Box::pin(host)) => panic!("the Host ended: {}", ended.unwrap_err()),
        settled = tokio::time::timeout(delay + Duration::from_secs(20), settled) => {
            if settled.is_err() {
                let view = view.lock().unwrap();
                panic!("no image result; sandbox={} image={}", view.sandbox, view.image);
            }
        }
    }
    let end = Instant::now();
    let (last, max) =
        crate::exec_core::test_points::read_poll_sends().expect("no outbound command poll");
    let send_gap = max.max(end - last);
    let stop_started = stop_start.await.unwrap();
    let view = view.lock().unwrap();
    eprintln!(
        "pull settled_after={:?} exchanges={} core_gap={:?} send_gap={send_gap:?} stop_started={stop_started} longest_poll={:?} max_delay={:?} ticks={} p99_ms={} p999_ms={} (101=overflow)",
        view.settled_after,
        view.exchanges_during_pull,
        view.longest_gap,
        probe.longest_poll,
        probe.max_delay,
        probe.delays.iter().sum::<u64>(),
        probe.percentile_ms(990),
        probe.percentile_ms(999)
    );
    assert!(
        stop_started,
        "the Stop of the sibling must start within one second"
    );
    assert_eq!(view.sandbox["phase"], "absent");
    assert_eq!(view.image["attempt"], 1);
    assert!(peer.seen().iter().all(|request| request.connection == 0));
    assert!(view.settled_after.unwrap() >= delay);
    let (status, present, elapsed) = lookup.get().expect("missing sibling receipt lookup");
    assert_eq!((*status, *present), ("absent", false));
    assert!(send_gap <= Duration::from_secs(10));
    assert!(view.longest_gap <= Duration::from_secs(10));
    if !delay.is_zero() {
        assert!(*elapsed <= Duration::from_secs(1));
        assert!(view.exchanges_during_pull > 1);
        assert!(probe.longest_poll <= STALL_LIMIT);
        assert!(probe.max_delay <= STALL_LIMIT);
        assert!(probe.percentile_ms(990) <= 20);
        assert!(probe.percentile_ms(999) <= 50);
    }
}
