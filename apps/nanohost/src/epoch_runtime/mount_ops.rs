//! Linux mount-table and bind-mount operations for `epoch_runtime` (Rank 4).
//!
//! Strictly below `credential_carrier`, `source_projection`, and `stop_verifier`.

use std::ffi::CString;
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};


pub(super) fn remount(path: &Path, writable: bool) -> Result<(), &'static str> {
    let mut flags = libc::MS_BIND | libc::MS_REMOUNT;
    if !writable {
        flags |= libc::MS_RDONLY;
    }
    mount(None, path, flags)
}

pub(super) fn mount(source: Option<&Path>, target: &Path, flags: libc::c_ulong) -> Result<(), &'static str> {
    let source = source.map(c_path).transpose()?;
    let target = c_path(target)?;
    // SAFETY: fixed mount flags and paths beneath the Epoch-owned mount or verified backing paths.
    if unsafe {
        libc::mount(
            source
                .as_ref()
                .map_or(std::ptr::null(), |path| path.as_ptr()),
            target.as_ptr(),
            std::ptr::null(),
            flags,
            std::ptr::null(),
        )
    } != 0
    {
        return Err("Sandbox source mount operation unproved");
    }
    Ok(())
}

pub(crate) fn unmount(path: &Path) -> Result<(), &'static str> {
    let path = c_path(path)?;
    // SAFETY: the caller has pinned the mount namespace and supplied its exact owned path.
    if unsafe { libc::umount2(path.as_ptr(), 0) } != 0 {
        return Err("Sandbox source remains mounted");
    }
    Ok(())
}

pub(super) fn c_path(path: &Path) -> Result<CString, &'static str> {
    CString::new(path.as_os_str().as_bytes()).map_err(|_| "Sandbox mount path invalid")
}

pub(super) fn mount_rows() -> Result<Vec<(PathBuf, bool)>, &'static str> {
    let table = fs::read_to_string("/proc/thread-self/mountinfo")
        .map_err(|_| "Sandbox mount inventory unreadable")?;
    table
        .lines()
        .map(|row| {
            let mut fields = row.split_whitespace().skip(4);
            let path = fields.next().ok_or("Sandbox mount inventory invalid")?;
            let mode = fields.next().ok_or("Sandbox mount inventory invalid")?;
            Ok((
                PathBuf::from(path),
                mode.split(',').any(|flag| flag == "ro"),
            ))
        })
        .collect()
}

/// Checks the start namespace before any former Epoch root can be removed or placed in custody.
pub(crate) fn require_prior_mounts_absent(root: &Path) -> Result<(), &'static str> {
    if mount_rows()?
        .iter()
        .any(|(mount, _)| mount != root && mount.starts_with(root))
    {
        return Err("NanoHost prior Epoch still has descendant mounts");
    }
    Ok(())
}

pub(crate) fn mount_present(path: &Path) -> Result<bool, &'static str> {
    Ok(mount_rows()?.iter().any(|(mount, _)| mount == path))
}

pub(crate) fn require_no_mounts(path: &Path) -> Result<(), &'static str> {
    if mount_rows()?
        .iter()
        .any(|(mount, _)| mount.starts_with(path))
    {
        return Err("Sandbox effect-capable mounts remain");
    }
    Ok(())
}

pub(super) fn require_read_only(path: &Path) -> Result<(), &'static str> {
    let rows = mount_rows()?;
    let mut matching = rows.iter().filter(|(mount, _)| mount == path);
    if matching.next().is_none_or(|(_, read_only)| !read_only) || matching.next().is_some() {
        return Err("Sandbox source parent is not proved read-only");
    }
    Ok(())
}

