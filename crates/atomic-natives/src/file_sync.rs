//! A plain `fsync(2)` of an open file (#6686), and a full sync of one macOS volume.
//!
//! On macOS, Node's `FileHandle.sync()` and `FileHandle.datasync()` both run `fcntl(F_FULLFSYNC)`, which also flushes
//! the drive's own write cache and takes milliseconds. SQLite on macOS syncs with plain `fsync(2)` unless
//! `PRAGMA fullfsync` is on, and Bun's `datasync()` does too. The JSONL session store syncs through this so it keeps
//! the same promise as the SQLite store on every runtime: what is acknowledged has reached the drive.

use napi_derive::napi;
#[cfg(unix)]
use std::io;

/// Syncs the file open at descriptor `fd` with `fsync(2)`, on a worker thread. The caller keeps `fd` open until the
/// returned promise settles. A call interrupted by a signal is made again. Fails on non-Unix platforms.
#[napi(js_name = "fsyncDescriptor")]
pub async fn fsync_descriptor(fd: i32) -> napi::Result<()> {
	#[cfg(unix)]
	{
		napi::tokio::task::spawn_blocking(move || fsync_retrying(fd))
			.await
			.map_err(|error| napi::Error::new(napi::Status::GenericFailure, error.to_string()))?
			.map_err(|error| napi::Error::new(napi::Status::GenericFailure, format!("fsync: {error}")))
	}
	#[cfg(not(unix))]
	{
		let _ = fd;
		Err(napi::Error::new(
			napi::Status::GenericFailure,
			"fsyncDescriptor is only supported on Unix",
		))
	}
}

/// Writes everything still in memory for the volume that holds `path` to that volume's disk and waits until it is
/// there, on a worker thread (`sync_volume_np(3)` with `SYNC_VOLUME_FULLSYNC | SYNC_VOLUME_WAIT`). A worktree snapshot
/// on macOS runs this on the mounted worktree before it clones the disk image file, so the clone holds every write
/// that finished before the save. Fails on other platforms.
#[napi(js_name = "syncVolume")]
pub async fn sync_volume(path: String) -> napi::Result<()> {
	#[cfg(target_os = "macos")]
	{
		napi::tokio::task::spawn_blocking(move || sync_volume_waiting(&path))
			.await
			.map_err(|error| napi::Error::new(napi::Status::GenericFailure, error.to_string()))?
			.map_err(|error| {
				napi::Error::new(napi::Status::GenericFailure, format!("sync_volume_np: {error}"))
			})
	}
	#[cfg(not(target_os = "macos"))]
	{
		let _ = path;
		Err(napi::Error::new(napi::Status::GenericFailure, "syncVolume is only supported on macOS"))
	}
}

#[cfg(target_os = "macos")]
fn sync_volume_waiting(path: &str) -> io::Result<()> {
	/// `<unistd.h>`: also flush the drive's write cache, and wait until the writes are done.
	const SYNC_VOLUME_FULLSYNC: libc::c_int = 0x01;
	const SYNC_VOLUME_WAIT: libc::c_int = 0x02;
	unsafe extern "C" {
		fn sync_volume_np(path: *const libc::c_char, flags: libc::c_int) -> libc::c_int;
	}
	let c_path = std::ffi::CString::new(path)
		.map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path contains a NUL byte"))?;
	loop {
		// SAFETY: `c_path` is NUL-terminated and outlives the call.
		let rc = unsafe { sync_volume_np(c_path.as_ptr(), SYNC_VOLUME_FULLSYNC | SYNC_VOLUME_WAIT) };
		if rc == 0 {
			return Ok(());
		}
		// It returns the error number itself; older systems returned -1 and set errno.
		let error =
			if rc == -1 { io::Error::last_os_error() } else { io::Error::from_raw_os_error(rc) };
		if error.kind() != io::ErrorKind::Interrupted {
			return Err(error);
		}
	}
}

#[cfg(unix)]
fn fsync_retrying(fd: i32) -> io::Result<()> {
	loop {
		// SAFETY: `fsync` reads only the descriptor, which the caller keeps open until this returns.
		if unsafe { libc::fsync(fd) } == 0 {
			return Ok(());
		}
		let error = io::Error::last_os_error();
		if error.kind() != io::ErrorKind::Interrupted {
			return Err(error);
		}
	}
}

#[cfg(all(test, unix))]
mod tests {
	use std::io::Write;
	use std::os::fd::AsRawFd;

	use super::*;

	#[test]
	fn syncs_an_open_file_and_refuses_a_closed_descriptor_6686() {
		let path = std::env::temp_dir().join(format!("atomic-fsync-{}", std::process::id()));
		let mut file = std::fs::File::create(&path).unwrap();
		file.write_all(b"line\n").unwrap();
		assert!(fsync_retrying(file.as_raw_fd()).is_ok());
		drop(file);
		std::fs::remove_file(&path).unwrap();
		let error = fsync_retrying(-1).unwrap_err();
		assert_eq!(error.raw_os_error(), Some(libc::EBADF));
	}

	#[cfg(target_os = "macos")]
	#[test]
	fn syncs_the_volume_of_a_folder_and_names_a_missing_one() {
		assert!(sync_volume_waiting(&std::env::temp_dir().to_string_lossy()).is_ok());
		let missing =
			std::env::temp_dir().join(format!("atomic-no-such-folder-{}", std::process::id()));
		let error = sync_volume_waiting(&missing.to_string_lossy()).unwrap_err();
		assert_eq!(error.raw_os_error(), Some(libc::ENOENT));
	}
}
