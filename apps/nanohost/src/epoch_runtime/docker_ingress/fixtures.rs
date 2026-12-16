//! Test-only fixtures for `epoch_runtime::docker_ingress`.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::collections::BTreeSet;
use std::io;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::Ordering;

use crate::exec_core::{EpochCancelToken, SystemClock};

use super::{DockerIngress, Incarnation, STARTUP_OWNER};

impl DockerIngress {
    pub(crate) fn start(path: &Path, upstream: &Path) -> io::Result<Self> {
        Self::start_with_ctx(
            path,
            upstream,
            Arc::new(SystemClock::new()),
            EpochCancelToken::new(),
            None,
        )
    }

    pub(crate) fn is_live(&self) -> bool {
        !self.listener.is_finished() && self.live.load(Ordering::Acquire)
    }

    pub(crate) fn admit(&self, name: &str) -> Result<(), &'static str> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "Docker admission unavailable")?;
        if self.listener.is_finished()
            || state.active.contains(STARTUP_OWNER)
            || state.entries.contains_key(name)
        {
            return Err("Docker admission conflicts with the original");
        }
        state
            .entries
            .insert(name.to_owned(), Incarnation::default());
        state.active.insert(name.to_owned());
        Ok(())
    }

    pub(crate) fn closed_mutations(
        &self,
        name: &str,
    ) -> Result<Option<BTreeSet<String>>, &'static str> {
        let state = self
            .state
            .lock()
            .map_err(|_| "Docker admission unavailable")?;
        if !self.is_live() || state.active.contains(name) {
            return Err("original Docker admission closure unproved");
        }
        Self::joined_mutations(&state, name)
    }
}
