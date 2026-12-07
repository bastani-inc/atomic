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
use crate::output_folder::checked_output_folder;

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
	/// The real path of the folder the output is written in, as [`checked_output_folder`] checked it; every step
	/// after the check, publishing included, goes through this path.
	folder: PathBuf,
	/// On Unix, the private folder (mode 0700, made by this process) a named temporary file is in until it is
	/// published: no other account can open it there, whatever its mode, so nobody else can hold it open for writing
	/// past the checks before it is published. Removed with the output's temporary name.
	#[cfg(unix)]
	staging: Option<PathBuf>,
}

impl TempOutput {
	/// Creates a mode-0600 temporary file in the same directory as `final_path`.
	///
	/// On Linux, tries `O_TMPFILE` first so a `SIGKILL` during a large copy/apply leaves zero
	/// files behind; falls back to a unique mode-0600 `O_CREAT | O_EXCL` file and reaps stale
	/// sibling `.blockdiff-*-<pid>-*.tmp` files whose owner process has exited.
	pub fn create_next_to(final_path: &Path, tag: &str) -> Result<Self, BlockdiffError> {
		let folder = checked_output_folder(final_path)?;
		reap_stale_siblings(&folder);

		#[cfg(target_os = "linux")]
		{
			if let Some(file) = try_open_o_tmpfile(&folder) {
				let label = folder.join(format!(".blockdiff-{tag}-tmpfile"));
				return Ok(Self {
					path: label,
					unnamed: true,
					file: Some(file),
					persisted: false,
					folder,
					staging: None,
				});
			}
		}

		Self::create_named_in(folder, tag)
	}

	/// Creates a named unique mode-0600 file in the same directory as `final_path` with `O_CREAT | O_EXCL`.
	#[cfg(test)]
	pub fn create_named_next_to(final_path: &Path, tag: &str) -> Result<Self, BlockdiffError> {
		Self::create_named_in(checked_output_folder(final_path)?, tag)
	}

	fn create_named_in(folder: PathBuf, tag: &str) -> Result<Self, BlockdiffError> {
		let pid = std::process::id();
		#[cfg(unix)]
		{
			use std::os::unix::fs::OpenOptionsExt;

			let staging = create_staging(&folder, tag, pid)?;
			let path = staging.join(format!("{tag}.tmp"));
			let file = match OpenOptions::new()
				.read(true)
				.write(true)
				.create_new(true)
				.mode(0o600)
				.custom_flags(libc::O_NOFOLLOW)
				.open(&path)
			{
				Ok(file) => file,
				Err(err) => {
					// Nothing was made at the name: only the folder this call made goes.
					let _ = std::fs::remove_dir(&staging);
					return Err(BlockdiffError::io(
						format!("Failed to create temporary file '{}'", path.display()),
						err,
					));
				},
			};
			// Exactly 0600, whatever the umask took away from the mode it was created with.
			{
				use std::os::fd::AsRawFd;
				// SAFETY: `file` is open; the mode is a permission mask.
				if unsafe { libc::fchmod(file.as_raw_fd(), 0o600) } != 0 {
					let err = io::Error::last_os_error();
					// The file this call made goes first, then its folder.
					drop(file);
					let _ = std::fs::remove_file(&path);
					let _ = std::fs::remove_dir(&staging);
					return Err(BlockdiffError::io(
						format!("Failed to set permissions on '{}'", path.display()),
						err,
					));
				}
			}
			let _ = file.try_lock();
			Ok(Self {
				path,
				#[cfg(target_os = "linux")]
				unnamed: false,
				file: Some(file),
				persisted: false,
				folder,
				staging: Some(staging),
			})
		}
		#[cfg(not(unix))]
		{
			let parent = folder.as_path();
			for _ in 0..128 {
				let candidate = unique_temp_path(parent, tag, pid);
				match OpenOptions::new().read(true).write(true).create_new(true).open(&candidate) {
					Ok(file) => {
						let _ = file.try_lock();
						return Ok(Self { path: candidate, file: Some(file), persisted: false, folder });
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
	}

	/// Creates the temporary file as an APFS clone of `source`, sharing all of its blocks until either file is written,
	/// owned by this process with mode 0600, in a private staging folder beside `final_path` (as
	/// [`TempOutput::create_next_to`] makes a named file there), and in the same folders only (see
	/// [`checked_output_folder`]). The clone keeps the source's mode until it is made 0600, and no other account can
	/// open it meanwhile: the staging folder is this process's own, mode 0700. It is made writable through a
	/// descriptor opened without following links, and reopened for writing only as that same file. Returns
	/// `Unsupported` where the volume can't clone (another volume, or a file system without clones), so the caller
	/// copies instead.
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

		let folder = checked_output_folder(final_path)?;
		reap_stale_siblings(&folder);
		let staging = create_staging(&folder, tag, std::process::id())?;
		let candidate = staging.join(format!("{tag}.tmp"));
		let fail = |error: BlockdiffError| {
			let _ = std::fs::remove_file(&candidate);
			let _ = std::fs::remove_dir(&staging);
			error
		};
		let c_candidate = CString::new(candidate.as_os_str().as_bytes())
			.map_err(|_| fail(BlockdiffError::invalid_input("path contains a NUL byte")))?;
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
			return Err(fail(match err.raw_os_error() {
				Some(libc::ENOTSUP | libc::EXDEV | libc::EINVAL | libc::ENOSYS) => {
					BlockdiffError::unsupported(format!(
						"cannot clone into '{}': {err}",
						folder.display()
					))
				},
				_ => BlockdiffError::io(format!("Failed to clone into '{}'", folder.display()), err),
			}));
		}
		// The clone keeps the source's permission bits (a read-only base is 0444): make it owner read-write through a
		// descriptor opened without following links, then open it for writing and check it is that same file.
		let opened = (|| -> io::Result<File> {
			let read_only =
				OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(&candidate)?;
			let first = read_only.metadata()?;
			if !first.file_type().is_file() || first.len() != source.metadata()?.len() {
				return Err(io::Error::other("the clone is not a regular file of the source's size"));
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
		match opened {
			Ok(file) => {
				let _ = file.try_lock();
				Ok(Self {
					path: candidate,
					file: Some(file),
					persisted: false,
					folder,
					staging: Some(staging),
				})
			},
			Err(err) => Err(fail(BlockdiffError::io(
				format!("Failed to open clone '{}'", candidate.display()),
				err,
			))),
		}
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
		// Published in the folder checked when this output was created, under `final_path`'s name.
		let final_path = &self.folder.join(final_path.file_name().ok_or_else(|| {
			BlockdiffError::invalid_input(format!("'{}' doesn't name a file", final_path.display()))
		})?);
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
		#[cfg(unix)]
		if let Some(staging) = self.staging.take() {
			let _ = std::fs::remove_dir(&staging);
		}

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
			#[cfg(unix)]
			if let Some(staging) = self.staging.take() {
				let _ = std::fs::remove_dir(&staging);
			}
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

#[cfg(not(unix))]
fn unique_temp_path(parent: &Path, tag: &str, pid: u32) -> PathBuf {
	unique_sibling_path(parent, tag, pid, "tmp")
}

/// `.blockdiff-<tag>-<pid>-<seq>-<hex>.<kind>` in `parent`: a temporary file (`tmp`) or a staging folder (`dir`).
fn unique_sibling_path(parent: &Path, tag: &str, pid: u32, kind: &str) -> PathBuf {
	let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
	let nanos = std::time::SystemTime::now()
		.duration_since(std::time::UNIX_EPOCH)
		.map_or(0, |d| d.as_nanos());
	parent.join(format!(".blockdiff-{tag}-{pid}-{seq}-{nanos:x}.{kind}"))
}

/// Makes a new folder in `folder`, mode 0700 whatever the umask, that only this account can open, for one named
/// temporary output, and checks it is a real folder this account owns with exactly that mode. A name already taken is
/// never used.
#[cfg(unix)]
fn create_staging(folder: &Path, tag: &str, pid: u32) -> Result<PathBuf, BlockdiffError> {
	use std::os::unix::fs::DirBuilderExt;

	for _ in 0..128 {
		let candidate = unique_sibling_path(folder, tag, pid, "dir");
		match std::fs::DirBuilder::new().mode(0o700).create(&candidate) {
			Ok(()) => {},
			Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
			Err(err) => {
				return Err(BlockdiffError::io(
					format!("Failed to create a private folder in '{}'", folder.display()),
					err,
				));
			},
		}
		// Set 0700 first by name (the umask can only take bits away, and a folder this account can't read can't be
		// opened); the name is safe to use, in a folder no other account can change. Then make the folder private through
		// one descriptor of it: drop every access control entry it took from the folder it is in (one that only lets
		// another account search it is enough to open a file inside), set 0700 again, and check it.
		let checked = (|| -> io::Result<()> {
			use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

			std::fs::set_permissions(&candidate, std::fs::Permissions::from_mode(0o700))?;
			let dir = OpenOptions::new()
				.read(true)
				.custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
				.open(&candidate)?;
			crate::output_folder::make_private(&dir)
		})();
		return match checked {
			Ok(()) => Ok(candidate),
			Err(err) => {
				let _ = std::fs::remove_dir(&candidate);
				Err(BlockdiffError::io(format!("Failed to check '{}'", candidate.display()), err))
			},
		};
	}
	Err(BlockdiffError::io(
		format!("Failed to allocate a unique private folder in '{}'", folder.display()),
		io::Error::new(io::ErrorKind::AlreadyExists, "exhausted folder name attempts"),
	))
}

/// Parses `.blockdiff-<tag>-<pid>-<seq>-<hex>.tmp` (a temporary file, `false`) or `....dir` (a staging folder,
/// `true`) and returns `<pid>` and which it is.
pub(crate) fn parse_temp_sibling(file_name: &str) -> Option<(u32, bool)> {
	let rest = file_name.strip_prefix(".blockdiff-")?;
	let (rest, staging) = match (rest.strip_suffix(".tmp"), rest.strip_suffix(".dir")) {
		(Some(rest), _) => (rest, false),
		(None, Some(rest)) => (rest, true),
		(None, None) => return None,
	};
	let mut parts = rest.rsplitn(4, '-');
	let _hex = parts.next()?;
	let _seq = parts.next()?;
	let pid_str = parts.next()?;
	let tag = parts.next()?;
	if tag.is_empty() {
		return None;
	}
	pid_str.parse::<u32>().ok().filter(|&pid| pid > 0).map(|pid| (pid, staging))
}

/// Whether the regular file at `path` is held by no process (its advisory lock can be taken), opened without following
/// a link or waiting on a pipe.
fn unlocked_file(path: &Path) -> bool {
	let mut options = OpenOptions::new();
	options.read(true).write(true);
	#[cfg(unix)]
	{
		use std::os::unix::fs::OpenOptionsExt;
		options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
	}
	options.open(path).is_ok_and(|file| {
		file.metadata().is_ok_and(|meta| meta.file_type().is_file()) && file.try_lock().is_ok()
	})
}

fn older_than_five_seconds(meta: &std::fs::Metadata) -> bool {
	meta
		.modified()
		.ok()
		.and_then(|t| t.elapsed().ok())
		.is_some_and(|age| age >= std::time::Duration::from_secs(5))
}

/// Best-effort cleanup of what a process that exited left in `dir`: stale `.blockdiff-*-<pid>-*.tmp` files, and
/// `.blockdiff-*-<pid>-*.dir` staging folders, only as this code makes them (see [`reap_staging`]).
pub fn reap_stale_siblings(dir: &Path) {
	let Ok(entries) = std::fs::read_dir(dir) else {
		return;
	};
	let my_pid = std::process::id();
	for entry in entries.flatten() {
		let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
			continue;
		};
		let Some((pid, staging)) = parse_temp_sibling(&name) else {
			continue;
		};
		if pid == my_pid {
			continue;
		}
		let path = entry.path();
		let dead = is_process_dead(pid);
		if staging {
			#[cfg(unix)]
			reap_staging(&path, dead);
			continue;
		}
		let unlocked = unlocked_file(&path);
		let stale_reused =
			unlocked && entry.metadata().is_ok_and(|meta| older_than_five_seconds(&meta));
		if (dead && unlocked) || stale_reused {
			let _ = std::fs::remove_file(&path);
		}
	}
}

/// Removes a staging folder a process that exited left at `path`, only as [`create_staging`] makes one: a real folder
/// this account owns with mode 0700, holding at most one regular `*.tmp` file that no process holds. Its file and then
/// the folder are removed one by one, never recursively; a folder holding anything else is left as it is.
#[cfg(unix)]
fn reap_staging(path: &Path, dead: bool) {
	use std::os::unix::fs::MetadataExt;

	// SAFETY: `geteuid` has no preconditions.
	let me = unsafe { libc::geteuid() };
	let Ok(st) = std::fs::symlink_metadata(path) else {
		return;
	};
	if !st.file_type().is_dir() || st.uid() != me || st.mode() & 0o7777 != 0o700 {
		return;
	}
	let Ok(entries) = std::fs::read_dir(path) else {
		return;
	};
	let entries: Vec<_> = entries.flatten().collect();
	match entries.as_slice() {
		[] => {
			if !dead && !older_than_five_seconds(&st) {
				return;
			}
		},
		[entry] => {
			let inner = entry.path();
			let is_temp_file = entry.file_name().to_str().is_some_and(|name| name.ends_with(".tmp"))
				&& std::fs::symlink_metadata(&inner).is_ok_and(|meta| meta.file_type().is_file());
			if !is_temp_file {
				return;
			}
			let unlocked = unlocked_file(&inner);
			let stale_reused = unlocked
				&& std::fs::symlink_metadata(&inner).is_ok_and(|meta| older_than_five_seconds(&meta));
			if !((dead && unlocked) || stale_reused) || std::fs::remove_file(&inner).is_err() {
				return;
			}
		},
		_ => return,
	}
	let _ = std::fs::remove_dir(path);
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

	// The destination exists: link the file under a name in a private staging folder (where no other account can open
	// it, whatever its mode), then rename it over the destination.
	let parent = parent_dir_of(final_path);
	let folder = create_staging(parent, "link", std::process::id())?;
	let staging = folder.join("link.tmp");
	let result = (|| {
		let c_staging = CString::new(staging.as_os_str().as_bytes())
			.map_err(|_| BlockdiffError::invalid_input("staging path contains a NUL byte"))?;
		// SAFETY: both paths are NUL-terminated; `AT_SYMLINK_FOLLOW` follows the `/proc/self/fd` link to the open file.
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
			return Err(BlockdiffError::io(
				format!("Failed to stage temporary link in '{}'", folder.display()),
				io::Error::last_os_error(),
			));
		}
		std::fs::rename(&staging, final_path).map_err(|rerr| {
			let _ = std::fs::remove_file(&staging);
			BlockdiffError::io(
				format!(
					"Failed to rename staged file '{}' to '{}'",
					staging.display(),
					final_path.display()
				),
				rerr,
			)
		})
	})();
	let _ = std::fs::remove_dir(&folder);
	result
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
		// Private, whatever the umask: output folders other members of its group can write are refused.
		#[cfg(unix)]
		std::fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o700)).unwrap();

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
		std::fs::create_dir(&root).unwrap();
		std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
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
							// The message names the folder's real path (`/private/var/…` for `/var/…` on macOS).
							message.contains(&format!(
								"chmod o-w {}",
								std::fs::canonicalize(&folder).unwrap().display()
							)),
							"{message}"
						);
					},
				}
			}
			assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 0, "{name}: something was left");
		}
		std::fs::remove_dir_all(&root).unwrap();
	}

	/// A fresh folder under the system's temporary folder with `mode`, removed when dropped.
	#[cfg(unix)]
	struct Folder(PathBuf);

	#[cfg(unix)]
	impl Folder {
		fn new(name: &str, mode: u32) -> Self {
			use std::os::unix::fs::PermissionsExt;
			let root =
				std::env::temp_dir().join(format!("atomic-blockdiff-{name}-{}", std::process::id()));
			let _ = std::fs::remove_dir_all(&root);
			std::fs::create_dir(&root).unwrap();
			std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
			let folder = root.join("out");
			std::fs::create_dir(&folder).unwrap();
			std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(mode)).unwrap();
			Self(std::fs::canonicalize(folder).unwrap())
		}

		fn names(&self) -> Vec<String> {
			let mut names: Vec<String> = std::fs::read_dir(&self.0)
				.unwrap()
				.map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
				.collect();
			names.sort();
			names
		}
	}

	#[cfg(unix)]
	impl Drop for Folder {
		fn drop(&mut self) {
			let _ = std::fs::remove_dir_all(self.0.parent().unwrap());
		}
	}

	#[cfg(unix)]
	#[test]
	fn a_named_temporary_output_stays_in_a_private_folder_until_it_is_published_with_its_final_mode()
	{
		use std::os::unix::fs::{MetadataExt, PermissionsExt};

		// A shared sticky folder, as /tmp is, and a final mode that lets other accounts write.
		let folder = Folder::new("staging", 0o1777);
		let output = folder.0.join("out.img");
		let mut temp = TempOutput::create_named_next_to(&output, "apply").unwrap();
		let staging = temp.path().parent().unwrap().to_path_buf();
		assert_eq!(staging.parent().unwrap(), folder.0);
		let name = staging.file_name().unwrap().to_string_lossy().into_owned();
		assert!(name.starts_with(".blockdiff-apply-") && name.ends_with(".dir"), "{name}");
		let st = std::fs::symlink_metadata(&staging).unwrap();
		assert!(st.file_type().is_dir());
		assert_eq!(st.mode() & 0o7777, 0o700, "no other account can open what is inside");
		// SAFETY: `geteuid` has no preconditions.
		assert_eq!(st.uid(), unsafe { libc::geteuid() });
		assert_eq!(std::fs::metadata(temp.path()).unwrap().mode() & 0o777, 0o600);
		temp.file_mut().write_all(b"verified bytes").unwrap();
		temp.persist_with_mode(&output, Some(0o666), true).unwrap();
		assert_eq!(folder.names(), vec!["out.img".to_string()]);
		assert_eq!(std::fs::metadata(&output).unwrap().permissions().mode() & 0o777, 0o666);
		assert_eq!(std::fs::read(&output).unwrap(), b"verified bytes");

		// Dropped before it is published, the file and its folder go.
		drop(TempOutput::create_named_next_to(&folder.0.join("other.img"), "apply").unwrap());
		assert_eq!(folder.names(), vec!["out.img".to_string()]);
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn an_unnamed_output_replacing_a_file_is_staged_in_a_private_folder() {
		let folder = Folder::new("link-staging", 0o1777);
		let output = folder.0.join("out.img");
		std::fs::write(&output, b"old").unwrap();
		let mut temp = TempOutput::create_next_to(&output, "apply").unwrap();
		temp.file_mut().write_all(b"new").unwrap();
		temp.persist_with_mode(&output, Some(0o644), false).unwrap();
		assert_eq!(std::fs::read(&output).unwrap(), b"new");
		assert_eq!(folder.names(), vec!["out.img".to_string()]);
	}

	#[cfg(unix)]
	#[test]
	fn a_staging_folder_a_dead_process_left_is_removed_only_as_it_was_made() {
		use std::os::unix::fs::PermissionsExt;

		let folder = Folder::new("reap-staging", 0o700);
		// A process ID no live process has.
		let stale = |seq: u32| folder.0.join(format!(".blockdiff-apply-99999999-{seq}-deadbeef.dir"));
		let staging = |seq: u32, mode: u32, files: &[&str]| {
			let path = stale(seq);
			std::fs::create_dir(&path).unwrap();
			for file in files {
				std::fs::write(path.join(file), b"x").unwrap();
			}
			std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode)).unwrap();
			path
		};
		staging(1, 0o700, &["apply.tmp"]);
		staging(2, 0o700, &[]);
		let extra = staging(3, 0o700, &["apply.tmp", "yours.txt"]);
		let open_mode = staging(4, 0o755, &["apply.tmp"]);
		let not_temp = staging(5, 0o700, &["yours.txt"]);
		let victim = folder.0.join("victim");
		std::fs::create_dir(&victim).unwrap();
		std::fs::write(victim.join("apply.tmp"), b"yours").unwrap();
		std::os::unix::fs::symlink(&victim, stale(6)).unwrap();

		reap_stale_siblings(&folder.0);

		let names = folder.names();
		assert!(
			!names.contains(&".blockdiff-apply-99999999-1-deadbeef.dir".to_string()),
			"{names:?}"
		);
		assert!(
			!names.contains(&".blockdiff-apply-99999999-2-deadbeef.dir".to_string()),
			"{names:?}"
		);
		for kept in [&extra, &open_mode, &not_temp, &stale(6)] {
			assert!(std::fs::symlink_metadata(kept).is_ok(), "{} was removed", kept.display());
		}
		assert_eq!(std::fs::read_dir(&extra).unwrap().count(), 2);
		assert_eq!(std::fs::read(victim.join("apply.tmp")).unwrap(), b"yours");
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn a_staging_folder_drops_the_access_control_entries_it_would_take_from_its_folder() {
		use std::ffi::CString;
		use std::os::unix::ffi::OsStrExt;

		// A default ACL that lets another user search what is made in the folder, but not write the folder itself.
		let folder = Folder::new("staging-acl", 0o700);
		let mut acl = 2u32.to_le_bytes().to_vec();
		for (tag, perm, id) in [
			(0x01u16, 7u16, u32::MAX),
			(0x02, 5, 65534),
			(0x04, 0, u32::MAX),
			(0x10, 5, u32::MAX),
			(0x20, 0, u32::MAX),
		] {
			acl.extend_from_slice(&tag.to_le_bytes());
			acl.extend_from_slice(&perm.to_le_bytes());
			acl.extend_from_slice(&id.to_le_bytes());
		}
		let c_path = CString::new(folder.0.as_os_str().as_bytes()).unwrap();
		// SAFETY: both strings are NUL-terminated and `acl` holds `acl.len()` bytes.
		let set = unsafe {
			libc::setxattr(
				c_path.as_ptr(),
				c"system.posix_acl_default".as_ptr(),
				acl.as_ptr().cast(),
				acl.len(),
				0,
			)
		};
		if set != 0 {
			eprintln!(
				"skipped: {} keeps no ACLs ({})",
				folder.0.display(),
				io::Error::last_os_error()
			);
			return;
		}
		let temp = TempOutput::create_named_next_to(&folder.0.join("out.img"), "apply").unwrap();
		let staging = temp.path().parent().unwrap();
		let has = |name: &str| {
			let c_staging = CString::new(staging.as_os_str().as_bytes()).unwrap();
			let c_name = CString::new(name).unwrap();
			// SAFETY: both strings are NUL-terminated; a null buffer of size 0 asks only for the size.
			unsafe {
				libc::lgetxattr(c_staging.as_ptr(), c_name.as_ptr(), std::ptr::null_mut(), 0) >= 0
			}
		};
		assert!(!has("system.posix_acl_access"), "the staging folder kept a named search entry");
		assert!(!has("system.posix_acl_default"));
	}

	#[cfg(target_os = "macos")]
	#[test]
	fn a_staging_folder_drops_the_access_control_entries_it_would_inherit_from_its_folder() {
		use std::os::unix::fs::PermissionsExt;

		// An inheritable entry that lets another account search what is made in the folder, but not change the folder.
		let folder = Folder::new("staging-acl", 0o700);
		let added = std::process::Command::new("/bin/chmod")
			.arg("+a")
			.arg("user:nobody allow search,list,file_inherit,directory_inherit")
			.arg(&folder.0)
			.status()
			.unwrap();
		assert!(added.success());
		let temp = TempOutput::create_named_next_to(&folder.0.join("out.img"), "apply").unwrap();
		assert_eq!(crate::output_folder::acl_entry_count(temp.path().parent().unwrap()).unwrap(), 0);
		drop(temp);

		// So does the folder an APFS clone of a base other accounts could write is made in.
		let base = folder.0.join("base.img");
		std::fs::write(&base, vec![3u8; 64 * 1024]).unwrap();
		std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o666)).unwrap();
		match TempOutput::clone_next_to(
			&File::open(&base).unwrap(),
			&folder.0.join("clone.img"),
			"apply",
		) {
			Ok(clone) => {
				assert_eq!(
					crate::output_folder::acl_entry_count(clone.path().parent().unwrap()).unwrap(),
					0
				);
			},
			Err(BlockdiffError::Unsupported { .. }) => {
				eprintln!("skipped the clone: this volume can't clone")
			},
			Err(err) => panic!("{err}"),
		}
	}

	/// Runs the test `name` of this test binary in a child process with umask `mask`, so it sees what a shell with that
	/// umask gives Atomic (the umask is the process's, so the test can't set it for itself among the others running).
	#[cfg(unix)]
	fn run_with_umask(name: &str, mask: &str) {
		let exe = std::env::current_exe().unwrap();
		let output = std::process::Command::new("sh")
			.arg("-c")
			.arg(format!("umask {mask} && exec \"$0\" --exact {name} --ignored --nocapture"))
			.arg(&exe)
			.output()
			.unwrap();
		let text = String::from_utf8_lossy(&output.stdout).into_owned()
			+ &String::from_utf8_lossy(&output.stderr);
		assert!(output.status.success(), "{text}");
		assert!(text.contains("1 passed"), "{text}");
	}

	#[cfg(unix)]
	#[test]
	fn a_named_temporary_output_is_made_private_under_a_restrictive_umask() {
		for mask in ["0277", "0477", "0077"] {
			run_with_umask(
				"atomic_file::tests::a_named_temporary_output_under_the_current_umask",
				mask,
			);
		}
	}

	#[cfg(unix)]
	#[test]
	#[ignore = "run by a_named_temporary_output_is_made_private_under_a_restrictive_umask, which sets the umask"]
	fn a_named_temporary_output_under_the_current_umask() {
		use std::os::unix::fs::MetadataExt;

		let folder = Folder::new("staging-umask", 0o700);
		let output = folder.0.join("out.img");
		let mut temp = TempOutput::create_named_next_to(&output, "apply").unwrap();
		let staging = temp.path().parent().unwrap().to_path_buf();
		assert_eq!(std::fs::symlink_metadata(&staging).unwrap().mode() & 0o7777, 0o700);
		assert_eq!(temp.file().metadata().unwrap().mode() & 0o7777, 0o600);
		temp.file_mut().write_all(b"bytes").unwrap();
		temp.persist_with_mode(&output, Some(0o644), true).unwrap();
		assert_eq!(std::fs::read(&output).unwrap(), b"bytes");
		assert_eq!(folder.names(), vec!["out.img".to_string()]);
	}
}
