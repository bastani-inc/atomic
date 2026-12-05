// Adapted from CognitionAI/blockdiff (https://github.com/CognitionAI/blockdiff)
// Pinned commit: 8d10a60bfb31a9dd773843395e9ab3d7bb6dff9c
// Change from upstream: crash-atomic temporary file creation (O_EXCL / create_new),
// sync, rename, and parent-directory sync so interrupted create/apply calls never
// leave a truncated or partially written output file behind.

use std::fs::{File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::error::BlockdiffError;

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// A freshly created temporary file in the destination's parent directory that removes itself
/// on drop unless [`TempOutput::persist`] succeeds.
pub struct TempOutput {
	path: PathBuf,
	file: Option<File>,
	persisted: bool,
}

impl TempOutput {
	/// Creates a unique file in the same directory as `final_path` with `O_CREAT | O_EXCL`.
	pub fn create_next_to(final_path: &Path, tag: &str) -> Result<Self, BlockdiffError> {
		let parent = parent_dir_of(final_path);
		let pid = std::process::id();

		for _ in 0..128 {
			let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
			let nanos = std::time::SystemTime::now()
				.duration_since(std::time::UNIX_EPOCH)
				.map_or(0, |d| d.as_nanos());
			let name = format!(".blockdiff-{tag}-{pid}-{seq}-{nanos:x}.tmp");
			let candidate = parent.join(name);
			match OpenOptions::new().read(true).write(true).create_new(true).open(&candidate) {
				Ok(file) => return Ok(Self { path: candidate, file: Some(file), persisted: false }),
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

	/// Creates a unique non-existent path in the same directory as `final_path` without opening it.
	/// Used by macOS `clonefile`, which atomically creates the destination path itself.
	#[cfg(target_os = "macos")]
	pub fn reserve_path_next_to(final_path: &Path, tag: &str) -> PathBuf {
		let parent = parent_dir_of(final_path);
		let pid = std::process::id();
		let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
		let nanos = std::time::SystemTime::now()
			.duration_since(std::time::UNIX_EPOCH)
			.map_or(0, |d| d.as_nanos());
		parent.join(format!(".blockdiff-{tag}-{pid}-{seq}-{nanos:x}.tmp"))
	}

	/// Wraps a temporary file that was already atomically created at `path` (for example by `clonefile`).
	#[cfg(target_os = "macos")]
	pub fn from_existing(path: PathBuf, file: File) -> Self {
		Self { path, file: Some(file), persisted: false }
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

	/// Syncs file contents, closes the handle, atomically renames to `final_path`, and syncs the
	/// parent directory on Unix.
	pub fn persist(mut self, final_path: &Path) -> Result<(), BlockdiffError> {
		let file = self.file.take().expect("TempOutput file still open before persist");
		sync_file_all(&file, &self.path)?;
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
		self.persisted = true;

		sync_parent_dir(final_path)?;
		Ok(())
	}
}

impl Drop for TempOutput {
	fn drop(&mut self) {
		if !self.persisted {
			let _ = self.file.take();
			let _ = std::fs::remove_file(&self.path);
		}
	}
}

pub fn parent_dir_of(path: &Path) -> &Path {
	match path.parent() {
		Some(p) if !p.as_os_str().is_empty() => p,
		_ => Path::new("."),
	}
}

/// Syncs an open file to storage, retrying `EINTR` on Unix.
pub fn sync_file_all(file: &File, path: &Path) -> Result<(), BlockdiffError> {
	#[cfg(unix)]
	{
		use std::os::fd::AsRawFd;
		fsync_fd(file.as_raw_fd())
			.map_err(|err| BlockdiffError::io(format!("Failed to fsync '{}'", path.display()), err))
	}
	#[cfg(not(unix))]
	{
		file
			.sync_all()
			.map_err(|err| BlockdiffError::io(format!("Failed to sync '{}'", path.display()), err))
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
					// Some virtual filesystems (e.g. certain FUSE/tmpfs mounts) return EINVAL/EROFS on dir fsync.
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
