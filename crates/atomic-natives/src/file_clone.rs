//! A copy-on-write clone of a file on macOS (`fclonefileat(2)`).
//!
//! Node's `fs.copyFile` with `COPYFILE_FICLONE_FORCE` fails with `ENOSYS` on macOS, and runtimes differ in how they
//! clone there, so a worktree snapshot clones its disk images through this binding: the clone shares every block of the
//! source until either file is written, and it takes milliseconds whatever the size.

use napi_derive::napi;

/// What `cloneFile` did: the clone was made from the regular file it reports, or it failed for the reason given.
#[napi(object)]
pub struct CloneFileOutcome {
	/// Set when no clone was made: the cause as an error name, such as `ENOTSUP` (the volume can't clone), `EXDEV`
	/// (another volume), `EEXIST` (`destination` exists), `ELOOP` (`source` is a link), `EFTYPE` (`source` isn't a
	/// regular file), or `ENOSYS` off macOS.
	pub code: Option<String>,
	/// What failed, for messages; set with `code`.
	pub message: Option<String>,
	/// The cloned source file's device and inode numbers, in decimal, when the clone was made.
	pub device: Option<String>,
	pub inode: Option<String>,
	/// The clone's size in bytes, when it was made.
	pub size: Option<f64>,
}

/// Creates `destination` as an APFS clone of the regular file at `source`, on a worker thread. A link at `source` is
/// refused, `destination` must not exist, and the clone is the caller's own. The source is opened once and cloned
/// through that descriptor, and the clone is checked to be a regular file whose size lies between the source's size
/// just before and just after the clone (a live disk image can grow meanwhile). With `expected_device` and
/// `expected_inode` (decimal), a source that is another file is refused with `ESTALE` before anything is cloned.
#[napi(js_name = "cloneFile")]
pub async fn clone_file(
	source: String,
	destination: String,
	expected_device: Option<String>,
	expected_inode: Option<String>,
) -> napi::Result<CloneFileOutcome> {
	#[cfg(target_os = "macos")]
	{
		let expected = match (expected_device, expected_inode) {
			(Some(device), Some(inode)) => match (device.parse::<u64>(), inode.parse::<u64>()) {
				(Ok(device), Ok(inode)) => Some((device, inode)),
				_ => {
					return Err(napi::Error::new(
						napi::Status::InvalidArg,
						"expected device and inode are decimal numbers",
					));
				},
			},
			_ => None,
		};
		napi::tokio::task::spawn_blocking(move || {
			match macos::clone(&source, &destination, expected) {
				Ok(cloned) => CloneFileOutcome {
					code: None,
					message: None,
					device: Some(cloned.device.to_string()),
					inode: Some(cloned.inode.to_string()),
					size: Some(cloned.size as f64),
				},
				Err((code, error)) => CloneFileOutcome {
					code: Some(code.to_string()),
					message: Some(format!("cloning '{source}' to '{destination}': {error}")),
					device: None,
					inode: None,
					size: None,
				},
			}
		})
		.await
		.map_err(|error| napi::Error::new(napi::Status::GenericFailure, error.to_string()))
	}
	#[cfg(not(target_os = "macos"))]
	{
		let _ = (source, destination, expected_device, expected_inode);
		Ok(CloneFileOutcome {
			code: Some("ENOSYS".to_string()),
			message: Some("cloneFile is only supported on macOS".to_string()),
			device: None,
			inode: None,
			size: None,
		})
	}
}

#[cfg(target_os = "macos")]
mod macos {
	use std::ffi::CString;
	use std::fs::{File, OpenOptions};
	use std::io;
	use std::os::fd::AsRawFd;
	use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

	/// `<sys/clonefile.h>`: the clone is the caller's own, not the source owner's.
	const CLONE_NOOWNERCOPY: u32 = 0x0002;

	pub struct Cloned {
		pub device: u64,
		pub inode: u64,
		pub size: u64,
	}

	/// Opens `path` for reading without following a link at it, and without waiting on a named pipe or device.
	fn open_no_follow(path: &str) -> io::Result<File> {
		OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).open(path)
	}

	pub fn clone(
		source: &str,
		destination: &str,
		expected: Option<(u64, u64)>,
	) -> Result<Cloned, (&'static str, io::Error)> {
		let failed = |error: io::Error| (errno_name(error.raw_os_error()), error);
		let source_file = open_no_follow(source).map_err(failed)?;
		let before = source_file.metadata().map_err(failed)?;
		if !before.file_type().is_file() {
			return Err(("EFTYPE", io::Error::other("the source is not a regular file")));
		}
		if expected.is_some_and(|(device, inode)| (before.dev(), before.ino()) != (device, inode)) {
			return Err(("ESTALE", io::Error::other("the source is not the file expected")));
		}
		let c_destination = CString::new(destination)
			.map_err(|_| ("EINVAL", io::Error::other("the destination contains a NUL byte")))?;
		// SAFETY: `source_file` is open and `c_destination` is NUL-terminated; `AT_FDCWD` resolves it as `open` does.
		let rc = unsafe {
			libc::fclonefileat(
				source_file.as_raw_fd(),
				libc::AT_FDCWD,
				c_destination.as_ptr(),
				CLONE_NOOWNERCOPY,
			)
		};
		if rc != 0 {
			return Err(failed(io::Error::last_os_error()));
		}
		// The clone exists now and is this call's: a check that fails below removes it, so a refused clone leaves
		// nothing behind.
		let checked = (|| {
			let after = source_file.metadata().map_err(failed)?;
			let clone =
				open_no_follow(destination).and_then(|file| file.metadata()).map_err(failed)?;
			if !clone.file_type().is_file() || clone.len() < before.len() || clone.len() > after.len()
			{
				return Err((
					"EIO",
					io::Error::other(format!(
						"the clone is not a regular file of the source's size ({} bytes, source {}..{} bytes)",
						clone.len(),
						before.len(),
						after.len()
					)),
				));
			}
			Ok(clone.len())
		})();
		match checked {
			Ok(size) => Ok(Cloned { device: before.dev(), inode: before.ino(), size }),
			Err(error) => {
				let _ = std::fs::remove_file(destination);
				Err(error)
			},
		}
	}

	pub fn errno_name(errno: Option<i32>) -> &'static str {
		match errno {
			Some(libc::ENOTSUP) => "ENOTSUP",
			Some(libc::EOPNOTSUPP) => "EOPNOTSUPP",
			Some(libc::EXDEV) => "EXDEV",
			Some(libc::EEXIST) => "EEXIST",
			Some(libc::ENOENT) => "ENOENT",
			Some(libc::ELOOP) => "ELOOP",
			Some(libc::EACCES) => "EACCES",
			Some(libc::EPERM) => "EPERM",
			Some(libc::ENOSPC) => "ENOSPC",
			Some(libc::EDQUOT) => "EDQUOT",
			Some(libc::EROFS) => "EROFS",
			Some(libc::EINVAL) => "EINVAL",
			Some(libc::ENOTDIR) => "ENOTDIR",
			Some(libc::EISDIR) => "EISDIR",
			_ => "EIO",
		}
	}
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
	use std::os::unix::fs::MetadataExt;

	use super::macos::clone;

	#[test]
	fn clones_a_regular_file_and_refuses_links_and_existing_destinations() {
		let dir = std::env::temp_dir().join(format!("atomic-clone-file-{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&dir);
		std::fs::create_dir_all(&dir).unwrap();
		let source = dir.join("source");
		let copy = dir.join("clone");
		std::fs::write(&source, b"blocks").unwrap();
		let cloned = clone(&source.to_string_lossy(), &copy.to_string_lossy(), None).unwrap();
		let source_meta = std::fs::metadata(&source).unwrap();
		assert_eq!(
			(cloned.device, cloned.inode, cloned.size),
			(source_meta.dev(), source_meta.ino(), 6)
		);
		assert_eq!(std::fs::read(&copy).unwrap(), b"blocks");

		// A source that isn't the file the caller expects is refused before anything is cloned.
		let other = dir.join("other");
		std::fs::write(&other, b"other").unwrap();
		let other_meta = std::fs::metadata(&other).unwrap();
		let expected = Some((other_meta.dev(), other_meta.ino()));
		let (code, _) =
			clone(&source.to_string_lossy(), &dir.join("not-this").to_string_lossy(), expected)
				.err()
				.unwrap();
		assert_eq!(code, "ESTALE");
		assert!(!dir.join("not-this").exists());
		let source_expected = Some((source_meta.dev(), source_meta.ino()));
		clone(&source.to_string_lossy(), &dir.join("this").to_string_lossy(), source_expected)
			.unwrap();

		std::fs::write(dir.join("kept"), b"someone else's").unwrap();
		let (code, _) =
			clone(&source.to_string_lossy(), &dir.join("kept").to_string_lossy(), None).err().unwrap();
		assert_eq!(code, "EEXIST");
		assert_eq!(std::fs::read(dir.join("kept")).unwrap(), b"someone else's");

		let link = dir.join("link");
		std::os::unix::fs::symlink(&source, &link).unwrap();
		let (code, _) =
			clone(&link.to_string_lossy(), &dir.join("from-link").to_string_lossy(), None)
				.err()
				.unwrap();
		assert_eq!(code, "ELOOP");
		assert!(!dir.join("from-link").exists());

		let (code, _) =
			clone(&dir.to_string_lossy(), &dir.join("from-folder").to_string_lossy(), None)
				.err()
				.unwrap();
		assert_eq!(code, "EFTYPE");

		// A named pipe with no writer is refused at once instead of waiting for one.
		let pipe = dir.join("pipe");
		let c_pipe = std::ffi::CString::new(pipe.to_string_lossy().as_bytes()).unwrap();
		// SAFETY: `c_pipe` is NUL-terminated.
		assert_eq!(unsafe { libc::mkfifo(c_pipe.as_ptr(), 0o600) }, 0);
		let (code, _) =
			clone(&pipe.to_string_lossy(), &dir.join("from-pipe").to_string_lossy(), None)
				.err()
				.unwrap();
		assert_eq!(code, "EFTYPE");
		assert!(!dir.join("from-pipe").exists());
		std::fs::remove_dir_all(&dir).unwrap();
	}
}
