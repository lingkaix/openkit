//! Test-only fixtures for `epoch_runtime::stop_verifier`.

use std::borrow::Cow;
use std::time::Instant;

use super::{StopContainers, cgroup_state, wait_state, write_control};

impl StopContainers {
    pub(crate) fn freeze(&self, deadline: Instant) -> Result<(), &'static str> {
        for group in &self.groups {
            if cgroup_state(group, &self.cgroup_root)?.is_some() {
                write_control(group, &self.cgroup_root, "cgroup.freeze", b"1")?;
                wait_state(group, &self.cgroup_root, deadline, |(_, frozen)| frozen)?;
            }
        }
        Ok(())
    }

    pub(crate) fn kill_join(&self, deadline: Instant) -> Result<(), &'static str> {
        for group in &self.groups {
            if let Some((populated, frozen)) = cgroup_state(group, &self.cgroup_root)? {
                if populated && !frozen {
                    return Err("Sandbox cgroup is no longer frozen");
                }
                if populated {
                    write_control(group, &self.cgroup_root, "cgroup.kill", b"1")?;
                    wait_state(group, &self.cgroup_root, deadline, |(populated, _)| {
                        !populated
                    })?;
                }
                if cgroup_state(group, &self.cgroup_root)?.is_some() {
                    write_control(group, &self.cgroup_root, "cgroup.freeze", b"0")?;
                    wait_state(group, &self.cgroup_root, deadline, |(populated, frozen)| {
                        !populated && !frozen
                    })?;
                }
            }
        }
        Ok(())
    }

    pub(crate) async fn remove_and_prove(
        &self,
        deadline: Instant,
    ) -> Result<(), Cow<'static, str>> {
        let bound = crate::exec_core::ExecDeadline::from_std_deadline(deadline);
        self.remove_and_prove_bound(&bound).await
    }
}
