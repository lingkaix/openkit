//! Machine-size Sandbox capacity calculation and off-loop full-machine pressure monitoring
//! (sprint-host Standards 3 and 5).
//!
//! Per-Sandbox machine resource budgets live in one block below so capacity defaults stay
//! anchored in a single owner.

use std::ffi::CString;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use crate::exec_core::{AttemptRuntime, EpochCancelToken, HostResourcePressure};

// Measured machine-size Sandbox budgets (sprint-host Standard 3): ~310 MiB separate working
// Sandbox RSS with ~1.65x headroom yields 512 MiB per Sandbox.
pub(crate) const HOST_RESERVE_MIB: u64 = 2_048;
pub(crate) const SANDBOX_RAM_MIB: u64 = 512;
pub(crate) const DISK_RESERVE_MIB: u64 = 4_096;
pub(crate) const SANDBOX_DISK_MIB: u64 = 2_048;
pub(crate) const DEFAULT_SLOT_CEILING: usize = 8;

/// Machine-full admission gates with hysteresis so running Sandboxes keep working while new starts
/// wait with an explicit `host:memory` or `host:disk` reason (sprint-host Standard 5).
pub(crate) const PRESSURE_MIN_AVAILABLE_RAM_MIB: u64 = 1_024;
pub(crate) const PRESSURE_RELEASE_RAM_MIB: u64 = 1_536;
pub(crate) const PRESSURE_MIN_AVAILABLE_DISK_MIB: u64 = 2_048;
pub(crate) const PRESSURE_RELEASE_DISK_MIB: u64 = 3_072;

const RESOURCE_MONITOR_INTERVAL: Duration = Duration::from_secs(2);

/// Computed Sandbox capacity for the current machine.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct MachineSandboxCapacity {
    pub(crate) total_ram_mib: u64,
    pub(crate) free_disk_mib: u64,
    pub(crate) default_slots: usize,
    pub(crate) max_slots: usize,
}

/// Instantaneous free memory and disk observed on the Host.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct ResourceAvailability {
    pub(crate) available_ram_mib: u64,
    pub(crate) free_disk_mib: u64,
}

/// Lock-free Host resource pressure flags updated off-loop and read synchronously by `HostControl`.
#[derive(Clone, Default)]
pub(crate) struct HostResourcePressureSignals {
    memory_full: Arc<AtomicBool>,
    disk_full: Arc<AtomicBool>,
}

impl HostResourcePressureSignals {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn pressure(&self) -> HostResourcePressure {
        HostResourcePressure {
            memory_full: self.memory_full.load(Ordering::Acquire),
            disk_full: self.disk_full.load(Ordering::Acquire),
        }
    }

    pub(crate) fn set_pressure(&self, pressure: HostResourcePressure) {
        self.memory_full
            .store(pressure.memory_full, Ordering::Release);
        self.disk_full.store(pressure.disk_full, Ordering::Release);
    }
}

/// Computes machine-derived default and maximum Sandbox counts from total RAM and free disk.
pub(crate) fn compute_machine_sandbox_capacity(
    total_ram_mib: u64,
    free_disk_mib: u64,
) -> MachineSandboxCapacity {
    let object_ceiling = crate::contract::Contract::MAX_SANDBOX_SLOTS.max(1);
    let ram_slots = total_ram_mib.saturating_sub(HOST_RESERVE_MIB) / SANDBOX_RAM_MIB;
    let disk_slots = free_disk_mib.saturating_sub(DISK_RESERVE_MIB) / SANDBOX_DISK_MIB;
    let max_slots = usize::try_from(ram_slots.min(disk_slots))
        .unwrap_or(object_ceiling)
        .clamp(1, object_ceiling);
    let default_slots = max_slots.clamp(1, DEFAULT_SLOT_CEILING);
    MachineSandboxCapacity {
        total_ram_mib,
        free_disk_mib,
        default_slots,
        max_slots,
    }
}

/// Resolves the effective Sandbox slot count from Core's optional `nanohost.maxSandboxes` and the
/// local machine capacity. Every value from `1` up works, bounded by the machine ceiling.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn resolve_effective_slots(
    configured: Option<usize>,
    capacity: MachineSandboxCapacity,
) -> usize {
    let machine_max = capacity.max_slots.max(1);
    match configured {
        Some(desired) => desired.max(1).min(machine_max),
        None => capacity.default_slots.clamp(1, machine_max),
    }
}

/// Evaluates Host resource pressure with hysteresis to avoid admission flapping at the threshold.
pub(crate) fn evaluate_resource_pressure(
    previous: HostResourcePressure,
    sample: ResourceAvailability,
) -> HostResourcePressure {
    let memory_full = if previous.memory_full {
        sample.available_ram_mib < PRESSURE_RELEASE_RAM_MIB
    } else {
        sample.available_ram_mib < PRESSURE_MIN_AVAILABLE_RAM_MIB
    };
    let disk_full = if previous.disk_full {
        sample.free_disk_mib < PRESSURE_RELEASE_DISK_MIB
    } else {
        sample.free_disk_mib < PRESSURE_MIN_AVAILABLE_DISK_MIB
    };
    HostResourcePressure {
        memory_full,
        disk_full,
    }
}

/// Parses `MemTotal` and `MemAvailable` (falling back to `MemFree`) in KiB from `/proc/meminfo`.
pub(crate) fn parse_meminfo_kib(content: &str) -> (Option<u64>, Option<u64>) {
    let mut total_kib = None;
    let mut available_kib = None;
    let mut free_kib = None;
    for line in content.lines() {
        let Some((key, rest)) = line.split_once(':') else {
            continue;
        };
        let value = rest
            .split_whitespace()
            .next()
            .and_then(|token| token.parse::<u64>().ok());
        match key.trim() {
            "MemTotal" => total_kib = value,
            "MemAvailable" => available_kib = value,
            "MemFree" => free_kib = value,
            _ => {}
        }
    }
    (total_kib, available_kib.or(free_kib))
}

fn statvfs_value<T: Into<u64>>(value: T) -> u64 {
    value.into()
}

fn free_disk_mib_for_path(path: &Path) -> Option<u64> {
    let mut candidate = path;
    while !candidate.exists() {
        candidate = candidate.parent()?;
    }
    let c_path = CString::new(candidate.as_os_str().as_bytes()).ok()?;
    let mut stat = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: `c_path` is a valid NUL-terminated path and `stat` is writable for `statvfs`.
    let rc = unsafe { libc::statvfs(c_path.as_ptr(), stat.as_mut_ptr()) };
    if rc != 0 {
        return None;
    }
    // SAFETY: `statvfs` returned 0 so `stat` is initialized.
    let stat = unsafe { stat.assume_init() };
    let frsize = statvfs_value(stat.f_frsize);
    let block_size = if frsize > 0 {
        frsize
    } else {
        statvfs_value(stat.f_bsize)
    };
    let free_bytes = statvfs_value(stat.f_bavail).saturating_mul(block_size);
    Some(free_bytes / (1024 * 1024))
}

fn minimum_free_disk_mib(paths: &[PathBuf]) -> Option<u64> {
    paths
        .iter()
        .filter_map(|path| free_disk_mib_for_path(path))
        .min()
}

/// Probes total RAM and minimum free disk across Host data roots. Falls back to `1` slot if the
/// platform metrics cannot be read so startup stays bounded and safe.
pub(crate) fn probe_machine_sandbox_capacity(paths: &[PathBuf]) -> MachineSandboxCapacity {
    let meminfo = std::fs::read_to_string("/proc/meminfo").ok();
    let total_ram_mib = meminfo
        .as_deref()
        .and_then(|text| parse_meminfo_kib(text).0)
        .map(|kib| kib / 1024);
    let free_disk_mib = minimum_free_disk_mib(paths);
    match (total_ram_mib, free_disk_mib) {
        (Some(ram), Some(disk)) => compute_machine_sandbox_capacity(ram, disk),
        _ => MachineSandboxCapacity {
            total_ram_mib: total_ram_mib.unwrap_or(0),
            free_disk_mib: free_disk_mib.unwrap_or(0),
            default_slots: 1,
            max_slots: 1,
        },
    }
}

/// Samples current available RAM and minimum free disk across Host data roots.
pub(crate) fn sample_host_resource_availability(paths: &[PathBuf]) -> Option<ResourceAvailability> {
    let meminfo = std::fs::read_to_string("/proc/meminfo").ok()?;
    let available_ram_mib = parse_meminfo_kib(&meminfo).1? / 1024;
    let free_disk_mib = minimum_free_disk_mib(paths)?;
    Some(ResourceAvailability {
        available_ram_mib,
        free_disk_mib,
    })
}

/// Spawns one off-loop Epoch monitor updating `signals` every 2 seconds without touching the main
/// control loop. Stops automatically when `epoch_cancel` fires.
pub(crate) fn spawn_host_resource_monitor(
    epoch_cancel: EpochCancelToken,
    paths: Vec<PathBuf>,
    signals: HostResourcePressureSignals,
) -> tokio::task::JoinHandle<()> {
    AttemptRuntime::spawn_epoch_standing_task("host-resource-pressure-monitor", async move {
        let mut interval = tokio::time::interval(RESOURCE_MONITOR_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut current = HostResourcePressure::default();
        loop {
            tokio::select! {
                biased;
                _ = epoch_cancel.wait_invalidated() => {
                    signals.set_pressure(HostResourcePressure::default());
                    return;
                }
                _ = interval.tick() => {
                    if epoch_cancel.is_invalidated() {
                        signals.set_pressure(HostResourcePressure::default());
                        return;
                    }
                    let probe_paths = paths.clone();
                    if let Ok(Some(sample)) = AttemptRuntime::spawn_epoch_blocking(
                        "host-resource-pressure-probe",
                        move || sample_host_resource_availability(&probe_paths),
                    ).await {
                        let next = evaluate_resource_pressure(current, sample);
                        if next != current {
                            current = next;
                            signals.set_pressure(current);
                        }
                    }
                }
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn machine_capacity_scales_from_one_up_and_clamps_configured_values() {
        let tiny = compute_machine_sandbox_capacity(3_072, 6_144);
        assert_eq!(tiny.max_slots, 1);
        assert_eq!(tiny.default_slots, 1);
        assert_eq!(resolve_effective_slots(None, tiny), 1);
        assert_eq!(resolve_effective_slots(Some(8), tiny), 1);

        let medium_host = compute_machine_sandbox_capacity(23_552, 80_000);
        assert_eq!(medium_host.max_slots, 37);
        assert_eq!(medium_host.default_slots, 8);
        assert_eq!(resolve_effective_slots(None, medium_host), 8);
        assert_eq!(resolve_effective_slots(Some(1), medium_host), 1);
        assert_eq!(resolve_effective_slots(Some(5), medium_host), 5);
        assert_eq!(resolve_effective_slots(Some(12), medium_host), 12);
        assert_eq!(resolve_effective_slots(Some(100), medium_host), 37);

        let ram_bound = compute_machine_sandbox_capacity(4_096, 80_000);
        assert_eq!(ram_bound.max_slots, 4);
        assert_eq!(ram_bound.default_slots, 4);

        let disk_bound = compute_machine_sandbox_capacity(65_536, 10_240);
        assert_eq!(disk_bound.max_slots, 3);
        assert_eq!(disk_bound.default_slots, 3);

        let huge = compute_machine_sandbox_capacity(512_000, 2_000_000);
        assert_eq!(huge.max_slots, 64);
        assert_eq!(huge.default_slots, 8);
    }

    #[test]
    fn resource_pressure_applies_hysteresis_for_memory_and_disk() {
        let clear = HostResourcePressure::default();
        assert_eq!(
            evaluate_resource_pressure(
                clear,
                ResourceAvailability {
                    available_ram_mib: 4_096,
                    free_disk_mib: 8_192,
                }
            ),
            clear
        );

        let low_mem = evaluate_resource_pressure(
            clear,
            ResourceAvailability {
                available_ram_mib: PRESSURE_MIN_AVAILABLE_RAM_MIB - 1,
                free_disk_mib: 8_192,
            },
        );
        assert_eq!(
            low_mem,
            HostResourcePressure {
                memory_full: true,
                disk_full: false,
            }
        );

        // Stays latched inside the hysteresis band, clears once above release threshold.
        assert_eq!(
            evaluate_resource_pressure(
                low_mem,
                ResourceAvailability {
                    available_ram_mib: PRESSURE_RELEASE_RAM_MIB - 1,
                    free_disk_mib: 8_192,
                }
            ),
            low_mem
        );
        assert_eq!(
            evaluate_resource_pressure(
                low_mem,
                ResourceAvailability {
                    available_ram_mib: PRESSURE_RELEASE_RAM_MIB,
                    free_disk_mib: PRESSURE_MIN_AVAILABLE_DISK_MIB - 1,
                }
            ),
            HostResourcePressure {
                memory_full: false,
                disk_full: true,
            }
        );
    }

    #[test]
    fn parse_meminfo_reads_total_and_available_with_free_fallback() {
        let sample = "MemTotal:       24117248 kB\nMemFree:         2000000 kB\nMemAvailable:   18432000 kB\n";
        assert_eq!(
            parse_meminfo_kib(sample),
            (Some(24_117_248), Some(18_432_000))
        );
        let fallback = "MemTotal: 8388608 kB\nMemFree: 4194304 kB\n";
        assert_eq!(
            parse_meminfo_kib(fallback),
            (Some(8_388_608), Some(4_194_304))
        );
    }
}
