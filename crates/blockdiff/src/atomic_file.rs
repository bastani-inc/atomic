// Adapted from CognitionAI/blockdiff (https://github.com/CognitionAI/blockdiff)
// Pinned commit: 8d10a60bfb31a9dd773843395e9ab3d7bb6dff9c
// Change from upstream: crash-atomic temporary file creation (O_TMPFILE + linkat on Linux
// where supported so SIGKILL leaves zero directory entries, falling back to mode-0600 O_EXCL
// named temp files with dead-PID sibling reaping), mode preservation via fchmod, sync, rename,
// and parent-directory sync.

use std::fs::{File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::error::BlockdiffError;

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// A freshly created temporary file in the destination's parent directory that leaves no
/// partial output behind on drop or crash unless [`TempOutput::persist`] succeeds.
pub struct TempOutput {
	/// Path on disk when backed by a named temp file, or synthetic diagnostic path for `O_TMPFILE`.
	path: PathBuf,
	/// True when backed by an unnamed Linux `O_TMPFILE` inode (no directory entry until persist).
	#[cfg(target_os = "linux")]
	unnamed: bool,
	file: Option<File>,
	persisted: bool,
}

impl TempOutput {
	/// Creates a mode-0600 temporary file in the same directory as `final_path`.
	///
	/// On Linux, tries `O_TMPFILE` first so a `SIGKILL` during a large copy/apply leaves zero
	/// files behind; falls back to a unique mode-0600 `O_CREAT | O_EXCL` file and reaps stale
	/// sibling `.blockdiff-*-<pid>-*.tmp` files whose owner process has exited.
	pub fn create_next_to(final_path: &Path, tag: &str) -> Result<Self, BlockdiffError> {
		let parent = parent_dir_of(final_path);
		check_output_folder(parent, final_path)?;
		reap_stale_siblings(parent);

		#[cfg(target_os = "linux")]
		{
			if let Some(file) = try_open_o_tmpfile(parent) {
				let label = parent.join(format!(".blockdiff-{tag}-tmpfile"));
				return Ok(Self { path: label, unnamed: true, file: Some(file), persisted: false });
			}
		}

		Self::create_named_next_to(final_path, tag)
	}

	/// Creates a named unique mode-0600 file in the same directory as `final_path` with `O_CREAT | O_EXCL`.
	pub fn create_named_next_to(final_path: &Path, tag: &str) -> Result<Self, BlockdiffError> {
		let parent = parent_dir_of(final_path);
		check_output_folder(parent, final_path)?;
		let pid = std::process::id();

		for _ in 0..128 {
			let candidate = unique_temp_path(parent, tag, pid);
			let mut opts = OpenOptions::new();
			opts.read(true).write(true).create_new(true);
			#[cfg(unix)]
			{
				use std::os::unix::fs::OpenOptionsExt;
				opts.mode(0o600);
			}
			match opts.open(&candidate) {
				Ok(file) => {
					let _ = file.try_lock();
					return Ok(Self {
						path: candidate,
						#[cfg(target_os = "linux")]
						unnamed: false,
						file: Some(file),
						persisted: false,
					});
				},
				Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
				Err(err) => {
					return Err(BlockdiffError::io(
						format!("Failed to create temporary file in '{}'", parent.display()),
						err,
					));
				},
			}
		}

		Err(BlockdiffError::io(
			format!("Failed to allocate unique temporary file in '{}'", parent.display()),
			io::Error::new(io::ErrorKind::AlreadyExists, "exhausted temporary filename attempts"),
		))
	}

	/// Creates the temporary file as an APFS clone of `source`, sharing all of its blocks until either file is written,
	/// owned by this process with mode 0600, beside `final_path`, as [`TempOutput::create_next_to`] creates a file there,
	/// and in the same folders only (see [`check_output_folder`]). The clone is made under a new name that fails when
	/// taken, made writable through a descriptor opened without following links, and reopened for writing only as that
	/// same file. Returns `Unsupported` where the volume can't clone (another volume, or a file system without clones),
	/// so the caller copies instead.
	#[cfg(target_os = "macos")]
	pub fn clone_next_to(
		source: &File,
		final_path: &Path,
		tag: &str,
	) -> Result<Self, BlockdiffError> {
		use std::ffi::CString;
		use std::os::fd::AsRawFd;
		use std::os::unix::ffi::OsStrExt;
		use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

		/// `<sys/clonefile.h>`: the clone is owned by the caller, not by the source's owner.
		const CLONE_NOOWNERCOPY: u32 = 0x0002;

		let parent = parent_dir_of(final_path);
		check_output_folder(parent, final_path)?;
		reap_stale_siblings(parent);
		let pid = std::process::id();
		for _ in 0..128 {
			let candidate = unique_temp_path(parent, tag, pid);
			let c_candidate = CString::new(candidate.as_os_str().as_bytes())
				.map_err(|_| BlockdiffError::invalid_input("path contains a NUL byte"))?;
			// SAFETY: `source` is open and `c_candidate` is NUL-terminated; `AT_FDCWD` resolves it as `open` does.
			let rc = unsafe {
				libc::fclonefileat(
					source.as_raw_fd(),
					libc::AT_FDCWD,
					c_candidate.as_ptr(),
					CLONE_NOOWNERCOPY,
				)
			};
			if rc != 0 {
				let err = io::Error::last_os_error();
				match err.raw_os_error() {
					Some(libc::EEXIST) => continue,
					Some(libc::ENOTSUP | libc::EXDEV | libc::EINVAL | libc::ENOSYS) => {
						return Err(BlockdiffError::unsupported(format!(
							"cannot clone into '{}': {err}",
							parent.display()
						)));
					},
					_ => {
						return Err(BlockdiffError::io(
							format!("Failed to clone into '{}'", parent.display()),
							err,
						));
					},
				}
			}
			// The clone keeps the source's permission bits (a read-only base is 0444): make it owner read-write through a
			// descriptor opened without following links, then open it for writing and check it is that same file.
			let opened = (|| -> io::Result<File> {
				let read_only =
					OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(&candidate)?;
				let first = read_only.metadata()?;
				if !first.file_type().is_file() || first.len() != source.metadata()?.len() {
					return Err(io::Error::other(
						"the clone is not a regular file of the source's size",
					));
				}
				// SAFETY: `read_only` is open; the mode is masked to permission bits.
				if unsafe { libc::fchmod(read_only.as_raw_fd(), 0o600) } != 0 {
					return Err(io::Error::last_os_error());
				}
				let file = OpenOptions::new()
					.read(true)
					.write(true)
					.custom_flags(libc::O_NOFOLLOW)
					.open(&candidate)?;
				let second = file.metadata()?;
				if second.dev() != first.dev() || second.ino() != first.ino() {
					return Err(io::Error::other("the clone changed while it was opened"));
				}
				Ok(file)
			})();
			return match opened {
				Ok(file) => {
					let _ = file.try_lock();
					Ok(Self { path: candidate, file: Some(file), persisted: false })
				},
				Err(err) => {
					let _ = std::fs::remove_file(&candidate);
					Err(BlockdiffError::io(
						format!("Failed to open clone '{}'", candidate.display()),
						err,
					))
				},
			};
		}
		Err(BlockdiffError::io(
			format!("Failed to allocate unique temporary file in '{}'", parent.display()),
			io::Error::new(io::ErrorKind::AlreadyExists, "exhausted temporary filename attempts"),
		))
	}

	pub fn path(&self) -> &Path {
		&self.path
	}

	pub fn file(&self) -> &File {
		self.file.as_ref().expect("TempOutput file still open before persist")
	}

	pub fn file_mut(&mut self) -> &mut File {
		self.file.as_mut().expect("TempOutput file still open before persist")
	}

	/// Applies `fallback_mode` (or the existing destination's mode if `final_path` already exists)
	/// via `fchmod` on Unix, syncs file contents, optionally reads back and SHA-256 hashes the
	/// open temporary file BEFORE publishing (so read failures never publish a corrupt/unreadable
	/// output at `final_path`), materializes or atomically renames to `final_path`, and syncs the
	/// parent directory on Unix.
	pub fn persist_with_mode(
		self,
		final_path: &Path,
		fallback_mode: Option<u32>,
		verify: bool,
	) -> Result<Option<String>, BlockdiffError> {
		self.persist_with_verifier(final_path, fallback_mode, |file, path| {
			if verify {
				Ok(Some(crate::platform::content::sha256_open_file(file, path)?))
			} else {
				Ok(None)
			}
		})
	}

	fn persist_with_verifier<F>(
		mut self,
		final_path: &Path,
		fallback_mode: Option<u32>,
		verifier: F,
	) -> Result<Option<String>, BlockdiffError>
	where
		F: FnOnce(&mut File, &Path) -> Result<Option<String>, BlockdiffError>,
	{
		let mut file = self.file.take().expect("TempOutput file still open before persist");
		#[cfg(unix)]
		{
			let target_mode = existing_file_mode(final_path).or(fallback_mode);
			if let Some(mode) = target_mode {
				fchmod_file(&file, &self.path, mode)?;
			}
		}
		#[cfg(not(unix))]
		let _ = fallback_mode;

		sync_file_all(&file, &self.path)?;

		let digest = verifier(&mut file, &self.path)?;

		#[cfg(target_os = "linux")]
		if self.unnamed {
			link_o_tmpfile_into_place(&file, final_path)?;
			drop(file);
			self.persisted = true;
			sync_parent_dir(final_path)?;
			return Ok(digest);
		}

		// On Unix, keep `file` open (retaining its exclusive advisory lock) across the rename so
		// a concurrent stale-temp reaper cannot unlink the temp path in the window before rename.
		// On Windows, close the handle before rename as required by the OS.
		#[cfg(not(unix))]
		drop(file);

		std::fs::rename(&self.path, final_path).map_err(|err| {
			BlockdiffError::io(
				format!(
					"Failed to rename temporary file '{}' to '{}'",
					self.path.display(),
					final_path.display()
				),
				err,
			)
		})?;
		#[cfg(unix)]
		drop(file);
		self.persisted = true;

		sync_parent_dir(final_path)?;
		Ok(digest)
	}
}

impl Drop for TempOutput {
	fn drop(&mut self) {
		if !self.persisted {
			let _ = self.file.take();
			#[cfg(target_os = "linux")]
			if self.unnamed {
				return;
			}
			let _ = std::fs::remove_file(&self.path);
		}
	}
}

/// Reads the permission bits (`mode & 0o7777`) of an open file on Unix, or `None` elsewhere.
pub fn file_permission_mode(file: &File) -> Option<u32> {
	#[cfg(unix)]
	{
		use std::os::unix::fs::PermissionsExt;
		file.metadata().ok().map(|m| m.permissions().mode() & 0o7777)
	}
	#[cfg(not(unix))]
	{
		let _ = file;
		None
	}
}

#[cfg(unix)]
fn existing_file_mode(path: &Path) -> Option<u32> {
	use std::os::unix::fs::PermissionsExt;
	std::fs::metadata(path).ok().map(|m| m.permissions().mode() & 0o7777)
}

#[cfg(unix)]
fn fchmod_file(file: &File, path: &Path, mode: u32) -> Result<(), BlockdiffError> {
	use std::os::fd::AsRawFd;
	// SAFETY: `file` is open and `mode` is masked to permission bits.
	let rc = unsafe { libc::fchmod(file.as_raw_fd(), (mode & 0o7777) as libc::mode_t) };
	if rc == 0 {
		Ok(())
	} else {
		Err(BlockdiffError::io(
			format!("Failed to set permissions on '{}'", path.display()),
			io::Error::last_os_error(),
		))
	}
}

fn unique_temp_path(parent: &Path, tag: &str, pid: u32) -> PathBuf {
	let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
	let nanos = std::time::SystemTime::now()
		.duration_since(std::time::UNIX_EPOCH)
		.map_or(0, |d| d.as_nanos());
	parent.join(format!(".blockdiff-{tag}-{pid}-{seq}-{nanos:x}.tmp"))
}

/// Parses `.blockdiff-<tag>-<pid>-<seq>-<hex>.tmp` and returns `<pid>` if valid.
pub(crate) fn parse_temp_sibling_pid(file_name: &str) -> Option<u32> {
	let rest = file_name.strip_prefix(".blockdiff-")?.strip_suffix(".tmp")?;
	let mut parts = rest.rsplitn(4, '-');
	let _hex = parts.next()?;
	let _seq = parts.next()?;
	let pid_str = parts.next()?;
	let tag = parts.next()?;
	if tag.is_empty() {
		return None;
	}
	pid_str.parse::<u32>().ok().filter(|&pid| pid > 0)
}

/// Best-effort cleanup of stale `.blockdiff-*-<pid>-*.tmp` files whose owner process has exited.
pub fn reap_stale_siblings(dir: &Path) {
	let Ok(entries) = std::fs::read_dir(dir) else {
		return;
	};
	let my_pid = std::process::id();
	for entry in entries.flatten() {
		let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
			continue;
		};
		let Some(pid) = parse_temp_sibling_pid(&name) else {
			continue;
		};
		if pid == my_pid {
			continue;
		}
		let path = entry.path();
		let dead = is_process_dead(pid);
		let unlocked = match OpenOptions::new().read(true).write(true).open(&path) {
			Ok(f) => f.try_lock().is_ok(),
			Err(_) => false,
		};
		let stale_reused = unlocked
			&& entry
				.metadata()
				.ok()
				.and_then(|m| m.modified().ok())
				.and_then(|t| t.elapsed().ok())
				.is_some_and(|age| age >= std::time::Duration::from_secs(5));
		if (dead && unlocked) || stale_reused {
			let _ = std::fs::remove_file(&path);
		}
	}
}

#[cfg(unix)]
fn is_process_dead(pid: u32) -> bool {
	let Ok(c_pid) = libc::pid_t::try_from(pid) else {
		return false;
	};
	// SAFETY: signal 0 checks process existence without sending a signal.
	let rc = unsafe { libc::kill(c_pid, 0) };
	if rc == 0 {
		return false;
	}
	io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

#[cfg(windows)]
fn is_process_dead(pid: u32) -> bool {
	use windows_sys::Win32::Foundation::{CloseHandle, ERROR_INVALID_PARAMETER};
	use windows_sys::Win32::System::Threading::{
		GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
	};
	const STILL_ACTIVE: u32 = 259;

	let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
	if handle.is_null() {
		return io::Error::last_os_error().raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32);
	}
	let mut code = 0u32;
	let ok = unsafe { GetExitCodeProcess(handle, &mut code) };
	unsafe {
		CloseHandle(handle);
	}
	ok != 0 && code != STILL_ACTIVE
}

#[cfg(not(any(unix, windows)))]
fn is_process_dead(_pid: u32) -> bool {
	false
}

#[cfg(target_os = "linux")]
fn try_open_o_tmpfile(dir: &Path) -> Option<File> {
	use std::ffi::CString;
	use std::os::fd::FromRawFd;
	use std::os::unix::ffi::OsStrExt;

	if !Path::new("/proc/self/fd").is_dir() {
		return None;
	}
	let c_dir = CString::new(dir.as_os_str().as_bytes()).ok()?;
	let flags = libc::O_TMPFILE | libc::O_RDWR | libc::O_CLOEXEC;
	// SAFETY: `c_dir` is NUL-terminated; mode `0o600` is valid for `O_TMPFILE`.
	let fd = unsafe { libc::open(c_dir.as_ptr(), flags, 0o600 as libc::c_uint) };
	if fd < 0 {
		return None;
	}
	// SAFETY: `fd` is a newly opened, valid file descriptor owned exclusively by this `File`.
	Some(unsafe { File::from_raw_fd(fd) })
}

#[cfg(target_os = "linux")]
fn link_o_tmpfile_into_place(file: &File, final_path: &Path) -> Result<(), BlockdiffError> {
	use std::ffi::CString;
	use std::os::fd::AsRawFd;
	use std::os::unix::ffi::OsStrExt;

	let proc_fd = CString::new(format!("/proc/self/fd/{}", file.as_raw_fd()))
		.map_err(|_| BlockdiffError::invalid_input("invalid proc fd path"))?;
	let c_final = CString::new(final_path.as_os_str().as_bytes())
		.map_err(|_| BlockdiffError::invalid_input("destination path contains a NUL byte"))?;

	// SAFETY: Both paths are NUL-terminated; `AT_SYMLINK_FOLLOW` dereferences `/proc/self/fd/<fd>`.
	let rc = unsafe {
		libc::linkat(
			libc::AT_FDCWD,
			proc_fd.as_ptr(),
			libc::AT_FDCWD,
			c_final.as_ptr(),
			libc::AT_SYMLINK_FOLLOW,
		)
	};
	if rc == 0 {
		return Ok(());
	}
	let err = io::Error::last_os_error();
	if err.kind() != io::ErrorKind::AlreadyExists {
		return Err(BlockdiffError::io(
			format!("Failed to link temporary file to '{}'", final_path.display()),
			err,
		));
	}

	let parent = parent_dir_of(final_path);
	let pid = std::process::id();
	for _ in 0..128 {
		let staging = unique_temp_path(parent, "link", pid);
		let c_staging = CString::new(staging.as_os_str().as_bytes())
			.map_err(|_| BlockdiffError::invalid_input("staging path contains a NUL byte"))?;
		let lrc = unsafe {
			libc::linkat(
				libc::AT_FDCWD,
				proc_fd.as_ptr(),
				libc::AT_FDCWD,
				c_staging.as_ptr(),
				libc::AT_SYMLINK_FOLLOW,
			)
		};
		if lrc != 0 {
			let lerr = io::Error::last_os_error();
			if lerr.kind() == io::ErrorKind::AlreadyExists {
				continue;
			}
			return Err(BlockdiffError::io(
				format!("Failed to stage temporary link in '{}'", parent.display()),
				lerr,
			));
		}
		if let Err(rerr) = std::fs::rename(&staging, final_path) {
			let _ = std::fs::remove_file(&staging);
			return Err(BlockdiffError::io(
				format!(
					"Failed to rename staged file '{}' to '{}'",
					staging.display(),
					final_path.display()
				),
				rerr,
			));
		}
		return Ok(());
	}

	Err(BlockdiffError::io(
		format!("Failed to allocate staging link in '{}'", parent.display()),
		io::Error::new(io::ErrorKind::AlreadyExists, "exhausted staging link attempts"),
	))
}

/// Refuses `parent`, the folder the output `final_path` is written in, when other accounts can write it and it isn't
/// sticky. Every output is made under a temporary name in that folder and published, or removed, by name: in such a
/// folder another account could rename or replace those files between the steps. In a sticky folder, such as `/tmp`,
/// only an entry's owner can rename or remove it, and a folder only its owner (and group) can write is the owner's
/// to manage, as for `cp`. Snapshot callers check their folders further (owner, ACL entries and the folders above).
/// The folder is read as every later step reaches it, links followed. Windows relies on the exclusive create and the
/// checks of the file opened.
#[cfg(unix)]
fn check_output_folder(parent: &Path, final_path: &Path) -> Result<(), BlockdiffError> {
	use std::os::unix::fs::MetadataExt;

	let mode = std::fs::metadata(parent)
		.map_err(|err| {
			BlockdiffError::io(format!("Failed to check folder '{}'", parent.display()), err)
		})?
		.mode();
	if mode & 0o002 != 0 && mode & 0o1000 == 0 {
		return Err(BlockdiffError::UnsafeOutputFolder {
			folder: parent.to_path_buf(),
			output: final_path.to_path_buf(),
			mode: mode & 0o7777,
		});
	}
	Ok(())
}

#[cfg(not(unix))]
fn check_output_folder(_parent: &Path, _final_path: &Path) -> Result<(), BlockdiffError> {
	Ok(())
}

pub fn parent_dir_of(path: &Path) -> &Path {
	match path.parent() {
		Some(p) if !p.as_os_str().is_empty() => p,
		_ => Path::new("."),
	}
}

/// Syncs an open file to storage, retrying `EINTR` on Unix and ignoring `PermissionDenied` on
/// read-only Windows handles.
pub fn sync_file_all(file: &File, path: &Path) -> Result<(), BlockdiffError> {
	#[cfg(unix)]
	{
		use std::os::fd::AsRawFd;
		fsync_fd(file.as_raw_fd())
			.map_err(|err| BlockdiffError::io(format!("Failed to fsync '{}'", path.display()), err))
	}
	#[cfg(not(unix))]
	{
		match file.sync_all() {
			Ok(()) => Ok(()),
			Err(err) if err.kind() == io::ErrorKind::PermissionDenied => Ok(()),
			Err(err) => Err(BlockdiffError::io(format!("Failed to sync '{}'", path.display()), err)),
		}
	}
}

#[cfg(unix)]
pub fn fsync_fd(fd: std::os::fd::RawFd) -> io::Result<()> {
	loop {
		// SAFETY: `fd` is a valid open file descriptor held by the caller.
		if unsafe { libc::fsync(fd) } == 0 {
			return Ok(());
		}
		let err = io::Error::last_os_error();
		if err.kind() != io::ErrorKind::Interrupted {
			return Err(err);
		}
	}
}

/// Syncs the parent directory of `path` on Unix so a rename is durable across power loss.
pub fn sync_parent_dir(path: &Path) -> Result<(), BlockdiffError> {
	#[cfg(unix)]
	{
		let parent = parent_dir_of(path);
		match File::open(parent) {
			Ok(dir) => {
				use std::os::fd::AsRawFd;
				if let Err(err) = fsync_fd(dir.as_raw_fd()) {
					let raw = err.raw_os_error();
					if raw != Some(libc::EINVAL) && raw != Some(libc::EROFS) && raw != Some(libc::EBADF)
					{
						return Err(BlockdiffError::io(
							format!("Failed to sync parent directory '{}'", parent.display()),
							err,
						));
					}
				}
				Ok(())
			},
			Err(err) => Err(BlockdiffError::io(
				format!("Failed to open parent directory '{}' for sync", parent.display()),
				err,
			)),
		}
	}
	#[cfg(not(unix))]
	{
		let _ = path;
		Ok(())
	}
}

#[cfg(test)]
mod tests {
	use std::io::Write;

	use super::*;

	#[test]
	fn failed_verify_leaves_no_output_and_removes_temp_file() {
		let dir =
			std::env::temp_dir().join(format!("atomic-blockdiff-verify-fail-{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&dir);
		std::fs::create_dir_all(&dir).unwrap();

		// 1. New destination: a verification failure must leave neither final_path nor temp files.
		let final_new = dir.join("out.bdiff");
		let mut tmp = TempOutput::create_named_next_to(&final_new, "create").unwrap();
		tmp.file_mut().write_all(b"unreadable-payload").unwrap();
		let err = tmp
			.persist_with_verifier(&final_new, None, |_file, path| {
				Err(BlockdiffError::io(
					format!("Failed to read '{}' for checksum", path.display()),
					io::Error::from_raw_os_error(5),
				))
			})
			.unwrap_err();
		assert_eq!(err.code(), "IO");
		assert!(!final_new.exists(), "failed verify must not publish final_path");
		let leftovers: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().collect();
		assert!(
			leftovers.is_empty(),
			"failed verify must remove temporary file, found {leftovers:?}"
		);

		// 2. Existing destination: a verification failure must preserve the existing contents untouched.
		let final_existing = dir.join("existing.bdiff");
		std::fs::write(&final_existing, b"previous-good-data").unwrap();
		let mut tmp2 = TempOutput::create_next_to(&final_existing, "create").unwrap();
		tmp2.file_mut().write_all(b"new-unreadable-payload").unwrap();
		let err2 = tmp2
			.persist_with_verifier(&final_existing, None, |_file, path| {
				Err(BlockdiffError::io(
					format!("Failed to read '{}' for checksum", path.display()),
					io::Error::from_raw_os_error(5),
				))
			})
			.unwrap_err();
		assert_eq!(err2.code(), "IO");
		assert_eq!(std::fs::read(&final_existing).unwrap(), b"previous-good-data");

		let _ = std::fs::remove_dir_all(&dir);
	}

	#[cfg(unix)]
	#[test]
	fn an_output_folder_other_accounts_can_change_is_refused_unless_it_is_sticky() {
		use std::os::unix::fs::PermissionsExt;

		let root = std::env::temp_dir()
			.join(format!("atomic-blockdiff-output-folder-{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&root);
		for (name, mode, allowed) in
			[("shared", 0o777, false), ("sticky", 0o1777, true), ("private", 0o755, true)]
		{
			let folder = root.join(name);
			std::fs::create_dir_all(&folder).unwrap();
			std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(mode)).unwrap();
			let output = folder.join("out.img");
			for made in [
				TempOutput::create_next_to(&output, "apply"),
				TempOutput::create_named_next_to(&output, "apply"),
			] {
				match made {
					Ok(temp) => {
						assert!(allowed, "{name}: a temporary output was made");
						drop(temp);
					},
					Err(err) => {
						assert!(!allowed, "{name}: {err}");
						assert_eq!(err.code(), "UNSAFE_OUTPUT_FOLDER");
						let message = err.to_string();
						assert!(message.contains("isn't sticky"), "{message}");
						assert!(
							message.contains(&format!("chmod o-w {}", folder.display())),
							"{message}"
						);
					},
				}
			}
			assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 0, "{name}: something was left");
		}
		std::fs::remove_dir_all(&root).unwrap();
	}
}
